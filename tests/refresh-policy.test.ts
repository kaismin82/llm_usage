import { afterEach, describe, expect, it, vi } from 'vitest';
import { isUserIdle } from '../src/core/idle';
import { defaultSettings, mergeSettings, minIntervalFor } from '../src/core/settings';
import { needsRefreshOnOpen, selectRefreshTargets, shouldRetryOnTabLoad, TAB_LOAD_RETRY_MS, withinCooldown } from '../src/core/refresh-policy';
import { clampInterval } from '../src/options/logic';
import { PROVIDER_IDS } from '../src/providers/types';
import { baseSnapshot } from '../src/providers/util';

const NOW = new Date('2026-10-01T12:00:00Z');
const minutesAgo = (m: number) => baseSnapshot('litellm', new Date(NOW.getTime() - m * 60_000));

describe('needsRefreshOnOpen', () => {
  it('refreshes only when the last attempt is older than the interval', () => {
    expect(needsRefreshOnOpen(undefined, 10, NOW.getTime())).toBe(true);
    expect(needsRefreshOnOpen(minutesAgo(5), 10, NOW.getTime())).toBe(false);
    expect(needsRefreshOnOpen(minutesAgo(11), 10, NOW.getTime())).toBe(true);
  });
});

describe('selectRefreshTargets', () => {
  const settings = { providers: { claude: { enabled: true }, zai: { enabled: true }, poe: { enabled: false } } };
  const fresh = { attemptedAt: new Date(NOW.getTime() - 5_000).toISOString() };
  const old = { attemptedAt: new Date(NOW.getTime() - 61_000).toISOString() };

  it('always refreshes an explicitly requested provider, even inside the cooldown', () => {
    expect(selectRefreshTargets({ provider: 'claude' }, settings, { claude: fresh }, NOW.getTime()))
      .toEqual(['claude']);
  });

  it('keeps the cooldown for whole-set refreshes', () => {
    expect(selectRefreshTargets({}, settings, { claude: fresh, zai: old }, NOW.getTime()))
      .toEqual(['zai']);
  });
});

describe('withinCooldown', () => {
  it('blocks refreshes within 60 seconds of the last attempt', () => {
    expect(withinCooldown(undefined, NOW.getTime())).toBe(false);
    expect(withinCooldown(baseSnapshot('litellm', new Date(NOW.getTime() - 30_000)), NOW.getTime())).toBe(true);
    expect(withinCooldown(baseSnapshot('litellm', new Date(NOW.getTime() - 61_000)), NOW.getTime())).toBe(false);
  });
});

describe('provider collection intervals', () => {
  it.each(PROVIDER_IDS)('defaults %s to one minute without enabling it', (id) => {
    const settings = mergeSettings(undefined);
    expect(settings.providers[id]).toMatchObject({ enabled: false, intervalMin: 1 });
  });

  it.each(PROVIDER_IDS)('allows one minute in the %s options field', (id) => {
    expect(clampInterval(1, minIntervalFor(id))).toBe(1);
    expect(clampInterval(0, minIntervalFor(id))).toBe(1);
  });

  it.each(PROVIDER_IDS)('retains saved %s configuration while enforcing the one minute floor', (id) => {
    const stored = defaultSettings();
    stored.providers[id] = { ...stored.providers[id], enabled: true, intervalMin: 0, apiKey: 'fixture-key' };
    const merged = mergeSettings(stored);
    expect(merged.providers[id]).toEqual({ ...stored.providers[id], intervalMin: 1 });
  });

  it.each([1, 17])('preserves an explicitly saved %s minute interval', (intervalMin) => {
    const stored = defaultSettings();
    stored.providers.litellm.intervalMin = intervalMin;
    expect(mergeSettings(stored).providers.litellm.intervalMin).toBe(intervalMin);
  });

  it('clampInterval honors a provider minimum', () => {
    expect(clampInterval(3, 10)).toBe(10);
    expect(clampInterval(15, 10)).toBe(15);
  });
});

describe('isUserIdle', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('is true for idle and locked, false for active, and fails open on errors', async () => {
    const queryState = vi.fn();
    vi.stubGlobal('chrome', { idle: { queryState } });
    queryState.mockResolvedValueOnce('idle');
    expect(await isUserIdle()).toBe(true);
    queryState.mockResolvedValueOnce('locked');
    expect(await isUserIdle()).toBe(true);
    queryState.mockResolvedValueOnce('active');
    expect(await isUserIdle()).toBe(false);
    queryState.mockRejectedValueOnce(new Error('boom'));
    expect(await isUserIdle()).toBe(false);
  });
});

describe('shouldRetryOnTabLoad', () => {
  it('resets the breaker on a finished page load for challenge, error and auth_required', () => {
    for (const status of ['challenge', 'error', 'auth_required'] as const) {
      expect(shouldRetryOnTabLoad(status, undefined, NOW.getTime())).toBe(true);
    }
  });

  it('ignores healthy or intentionally paused providers', () => {
    for (const status of ['ok', 'stale', 'not_configured', 'rate_limited'] as const) {
      expect(shouldRetryOnTabLoad(status, undefined, NOW.getTime())).toBe(false);
    }
  });

  it('retries at most once per interval', () => {
    const last = NOW.getTime();
    expect(shouldRetryOnTabLoad('challenge', last, last + TAB_LOAD_RETRY_MS - 1)).toBe(false);
    expect(shouldRetryOnTabLoad('challenge', last, last + TAB_LOAD_RETRY_MS)).toBe(true);
  });
});
