import { describe, expect, it } from 'vitest';
import { defaultSettings } from '../src/core/settings';
import { claudePlatformAdapter } from '../src/providers/claude-platform';
import { makeCtx as makeBaseCtx, type MakeCtxOptions } from './helpers';

// Default settings carry the owner's cycleDay (17); these suites exercise the calendar month unless a test opts in.
const makeCtx = (opts: MakeCtxOptions) => makeBaseCtx({ ...opts, providerSettings: { cycleDay: undefined, ...opts.providerSettings } });

const COST = 'https://api.anthropic.com/v1/organizations/cost_report';
const FINAL_BUCKET_NOW = new Date('2026-10-02T00:00:00Z');

function page(amounts: string[], opts: { hasMore?: boolean; nextPage?: string } = {}) {
  return {
    data: [{
      starting_at: '2026-10-01T00:00:00Z',
      ending_at: '2026-10-02T00:00:00Z',
      results: amounts.map((amount) => ({ amount, currency: 'USD' })),
    }],
    has_more: opts.hasMore ?? false,
    next_page: opts.nextPage ?? null,
  };
}

describe('claudePlatformAdapter', () => {
  it('requires an admin key before any request', async () => {
    const ctx = makeCtx({ provider: 'claude_platform', routes: [] });
    const snapshot = await claudePlatformAdapter.fetchSnapshot(ctx);
    expect(snapshot).toMatchObject({ status: 'not_configured' });
    expect(ctx.calls).toHaveLength(0);
  });

  it('sums the UTC month in cents against the configured limit', async () => {
    const ctx = makeCtx({
      provider: 'claude_platform',
      now: FINAL_BUCKET_NOW,
      providerSettings: { apiKey: 'sk-ant-admin01-test', monthlyLimitUsd: 200 },
      routes: [{ match: COST, reply: { json: page(['10000', '5000']) } }],
    });

    const snapshot = await claudePlatformAdapter.fetchSnapshot(ctx);

    expect(ctx.calls[0].url).toContain('starting_at=2026-10-01T00:00:00.000Z');
    expect(ctx.calls[0].url).toContain('ending_at=2026-11-01T00:00:00.000Z');
    expect(ctx.calls[0].init?.headers).toMatchObject({ 'x-api-key': 'sk-ant-admin01-test', 'anthropic-version': '2023-06-01' });
    expect(ctx.calls[0].init?.credentials).toBe('omit');
    expect(snapshot.status).toBe('ok');
    const month = snapshot.windows[0];
    expect(month).toMatchObject({ kind: 'month', unit: 'usd', usedAmount: 150, limitAmount: 200, usedPercent: 75, resetsAt: '2026-11-01T00:00:00.000Z', periodTz: 'UTC' });
    expect(snapshot.balance).toMatchObject({ amount: 50, unit: 'usd', limit: 200, resetsAt: '2026-11-01T00:00:00.000Z' });
  });

  it('follows pagination and stops at the last page', async () => {
    const ctx = makeCtx({
      provider: 'claude_platform',
      now: FINAL_BUCKET_NOW,
      providerSettings: { apiKey: 'k' },
      routes: [
        { match: /page=pg2/, reply: { json: page(['250'], {}) } },
        { match: COST, reply: { json: page(['1000'], { hasMore: true, nextPage: 'pg2' }) } },
      ],
    });

    const snapshot = await claudePlatformAdapter.fetchSnapshot(ctx);

    expect(ctx.calls).toHaveLength(2);
    expect(ctx.calls[1].url).toContain('page=pg2');
    expect(snapshot.windows[0]?.usedAmount).toBe(12.5);
  });

  it('keeps usage visible without a limit when monthlyLimitUsd is 0', async () => {
    const ctx = makeCtx({
      provider: 'claude_platform',
      now: FINAL_BUCKET_NOW,
      providerSettings: { apiKey: 'k', monthlyLimitUsd: 0 },
      routes: [{ match: COST, reply: { json: page(['1000']) } }],
    });

    const snapshot = await claudePlatformAdapter.fetchSnapshot(ctx);

    expect(snapshot.windows[0]?.usedAmount).toBe(10);
    expect(snapshot.windows[0]?.limitAmount).toBeUndefined();
    expect(snapshot.windows[0]?.usedPercent).toBeUndefined();
    expect(snapshot.balance).toBeUndefined();
  });

  it('measures a configured grant span instead of the calendar month', async () => {
    const ctx = makeCtx({
      provider: 'claude_platform',
      now: new Date('2026-11-05T00:00:00Z'),
      providerSettings: { apiKey: 'k', monthlyLimitUsd: 200, grantStart: '2026-10-27', grantEnd: '2026-11-19' },
      routes: [{ match: COST, reply: { json: page(['12715']) } }],
    });
    const snapshot = await claudePlatformAdapter.fetchSnapshot(ctx);
    const url = ctx.calls.find((call) => call.url.startsWith(COST))?.url ?? '';
    expect(url).toContain('starting_at=2026-10-27T00:00:00.000Z');
    expect(url).toContain('ending_at=2026-11-19T00:00:00.000Z');
    expect(snapshot.windows[0]).toMatchObject({ resetsAt: '2026-11-19T00:00:00.000Z', usedAmount: 127.15 });
    expect(snapshot.windows[0].label).toContain('부여 기간');
    expect(snapshot.balance?.label).toContain('남은 크레딧');
  });

  it('falls back to the calendar month once the grant span has ended', async () => {
    const ctx = makeCtx({
      provider: 'claude_platform',
      now: new Date('2026-11-25T00:00:00Z'),
      providerSettings: { apiKey: 'k', grantStart: '2026-10-27', grantEnd: '2026-11-19' },
      routes: [{ match: COST, reply: { json: page(['100']) } }],
    });
    await claudePlatformAdapter.fetchSnapshot(ctx);
    const url = ctx.calls.find((call) => call.url.startsWith(COST))?.url ?? '';
    expect(url).toContain('starting_at=2026-11-01T00:00:00.000Z');
  });

  it('does not request the cost report on the 1st, when no UTC day is complete yet', async () => {
    const ctx = makeCtx({
      provider: 'claude_platform',
      providerSettings: { apiKey: 'k' },
      routes: [{ match: COST, reply: { status: 400, json: { error: { message: 'Invalid date range' } } } }],
    });
    const snapshot = await claudePlatformAdapter.fetchSnapshot(ctx);
    expect(ctx.calls.some((call) => call.url.startsWith(COST))).toBe(false);
    expect(snapshot.status).not.toBe('error');
  });

  it('maps auth failures, rate limits and schema changes without inventing usage', async () => {
    const authCtx = makeCtx({
      provider: 'claude_platform',
      providerSettings: { apiKey: 'k' },
      now: FINAL_BUCKET_NOW,
      routes: [{ match: COST, reply: { status: 401, json: { error: { type: 'authentication_error' } } } }],
    });
    expect(await claudePlatformAdapter.fetchSnapshot(authCtx)).toMatchObject({ status: 'auth_required', windows: [] });

    const limitCtx = makeCtx({
      provider: 'claude_platform',
      providerSettings: { apiKey: 'k' },
      now: FINAL_BUCKET_NOW,
      routes: [{ match: COST, reply: { status: 429, headers: { 'retry-after': '30' } } }],
    });
    const limited = await claudePlatformAdapter.fetchSnapshot(limitCtx);
    expect(limited.status).toBe('rate_limited');
    expect(limited.error?.retryAt).toBeDefined();

    const schemaCtx = makeCtx({
      provider: 'claude_platform',
      providerSettings: { apiKey: 'k' },
      now: FINAL_BUCKET_NOW,
      routes: [{ match: COST, reply: { json: { data: [{ results: [{ amount: '1', currency: 'EUR' }] }] } } }],
    });
    expect(await claudePlatformAdapter.fetchSnapshot(schemaCtx)).toMatchObject({ status: 'schema_changed' });
  });

  describe('confirmed cost plus an estimate for the span the cost report has not reached', () => {
    const NOW = new Date('2026-10-28T04:37:54Z');
    const USAGE = 'https://api.anthropic.com/v1/organizations/usage_report/messages';
    const costThrough = (endingAt: string, amount = '2362') => ({
      data: [{ starting_at: '2026-10-27T00:00:00Z', ending_at: endingAt, results: [{ amount, currency: 'USD' }] }],
      has_more: false, next_page: null,
    });
    const row = (extra: Record<string, unknown> = {}) => ({
      model: 'claude-sonnet-5-5', service_tier: 'standard', speed: 'standard', inference_geo: 'global',
      uncached_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0,
      cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 }, server_tool_use: { web_search_requests: 0 }, ...extra,
    });
    const usage = (buckets: Array<{ start: string; rows: unknown[] }>) => ({
      data: buckets.map((bucket) => ({ starting_at: bucket.start, ending_at: bucket.start, results: bucket.rows })), has_more: false, next_page: null,
    });
    const ctxFor = (cost: unknown, usageReply: { status?: number; json?: unknown }, limit = 200, now: Date = NOW) => makeCtx({
      provider: 'claude_platform', now, providerSettings: { apiKey: 'sk-ant-admin01-test', monthlyLimitUsd: limit },
      routes: [{ match: USAGE, reply: usageReply }, { match: COST, reply: { json: cost } }],
    });
    const costBuckets = (buckets: Array<{ start: string; end: string; amount: string }>) => ({
      data: buckets.map((bucket) => ({ starting_at: bucket.start, ending_at: bucket.end, results: [{ amount: bucket.amount, currency: 'USD' }] })),
      has_more: false, next_page: null,
    });

    it('adds the estimate to the confirmed total, splits it in the label and ignores buckets the cost report already covers', async () => {
      const ctx = ctxFor(costThrough('2026-10-28T00:00:00Z'), { json: usage([
        { start: '2026-10-27T23:00:00Z', rows: [row({ output_tokens: 1_000_000 })] },
        { start: '2026-10-28T01:00:00Z', rows: [row({ output_tokens: 1_000_000 })] },
      ]) });
      const snapshot = await claudePlatformAdapter.fetchSnapshot(ctx);
      const month = snapshot.windows[0];
      expect(snapshot.status).toBe('ok');
      expect(month?.usedAmount).toBeCloseTo(33.62, 6);
      expect(month?.usedPercent).toBeCloseTo(16.81, 6);
      expect(month?.label).toBe('이번달 (UTC) · 확정 $23.62 + 오늘 추정 $10.00');
      expect(snapshot.balance).toMatchObject({ label: '남은 한도 (추정 포함)' });
      expect(snapshot.balance?.amount).toBeCloseTo(166.38, 6);
      const usageCall = ctx.calls[1];
      expect(usageCall?.url).toContain('starting_at=2026-10-28T00:00:00Z');
      expect(usageCall?.url).toContain('bucket_width=1h');
      expect(usageCall?.url).toContain('group_by[]=service_tier');
      expect(usageCall?.init?.credentials).toBe('omit');
    });

    it('does not ask for or add an estimate once a FINAL bucket ends at the present moment', async () => {
      const ctx = ctxFor(costThrough('2026-10-28T00:00:00Z'), { json: usage([{ start: '2026-10-28T01:00:00Z', rows: [row({ output_tokens: 1_000_000 })] }]) }, 200, new Date('2026-10-28T00:00:00Z'));
      const snapshot = await claudePlatformAdapter.fetchSnapshot(ctx);
      expect(ctx.calls).toHaveLength(1);
      expect(snapshot.windows[0]).toMatchObject({ label: '이번달 (UTC)', usedAmount: 23.62 });
      expect(snapshot.balance?.label).toBe('남은 한도');
    });

    it('treats a bucket still ending in the future as non-final: drops its amount and estimates today from tokens', async () => {
      const ctx = ctxFor(costBuckets([
        { start: '2026-10-27T00:00:00Z', end: '2026-10-28T00:00:00Z', amount: '2362' },
        { start: '2026-10-28T00:00:00Z', end: '2026-10-29T00:00:00Z', amount: '0' },
      ]), { json: usage([{ start: '2026-10-28T01:00:00Z', rows: [row({ output_tokens: 1_000_000 })] }]) });
      const snapshot = await claudePlatformAdapter.fetchSnapshot(ctx);
      expect(ctx.calls).toHaveLength(2);
      expect(ctx.calls[1]?.url).toContain('starting_at=2026-10-28T00:00:00Z');
      expect(snapshot.windows[0]?.usedAmount).toBeCloseTo(33.62, 6);
      expect(snapshot.windows[0]?.label).toBe('이번달 (UTC) · 확정 $23.62 + 오늘 추정 $10.00');
      expect(snapshot.balance?.label).toBe('남은 한도 (추정 포함)');
    });

    it('does not double-count a partially attributed open day: the partial amount is dropped and the day is token-estimated', async () => {
      const ctx = ctxFor(costBuckets([
        { start: '2026-10-27T00:00:00Z', end: '2026-10-28T00:00:00Z', amount: '2362' },
        { start: '2026-10-28T00:00:00Z', end: '2026-10-29T00:00:00Z', amount: '150' },
      ]), { json: usage([{ start: '2026-10-28T01:00:00Z', rows: [row({ output_tokens: 1_000_000 })] }]) });
      const snapshot = await claudePlatformAdapter.fetchSnapshot(ctx);
      expect(snapshot.windows[0]?.usedAmount).toBeCloseTo(33.62, 6);
      expect(snapshot.windows[0]?.label).toBe('이번달 (UTC) · 확정 $23.62 + 오늘 추정 $10.00');
    });

    it('shows only the confirmed value and says so when the usage report cannot be read', async () => {
      const snapshot = await claudePlatformAdapter.fetchSnapshot(ctxFor(costThrough('2026-10-28T00:00:00Z'), { status: 401, json: {} }));
      expect(snapshot.status).toBe('ok');
      expect(snapshot.windows[0]?.usedAmount).toBeCloseTo(23.62, 6);
      expect(snapshot.windows[0]?.label).toBe('이번달 (UTC) · 확정만 (오늘 추정 불가)');
    });

    it('counts non-standard rows, unknown models and web searches as excluded instead of pricing them', async () => {
      const snapshot = await claudePlatformAdapter.fetchSnapshot(ctxFor(costThrough('2026-10-28T00:00:00Z'), { json: usage([{ start: '2026-10-28T01:00:00Z', rows: [
        row({ output_tokens: 1_000_000, server_tool_use: { web_search_requests: 2 } }),
        row({ output_tokens: 5000, service_tier: 'priority' }),
        row({ model: 'claude-future-9', output_tokens: 5000 }),
      ] }]) }));
      expect(snapshot.windows[0]?.usedAmount).toBeCloseTo(33.62, 6);
      expect(snapshot.windows[0]?.label).toBe('이번달 (UTC) · 확정 $23.62 + 오늘 추정 $10.00 (추정 제외 3개)');
    });

    it('uses daily buckets and a different label when the cost report is more than a week behind', async () => {
      const ctx = ctxFor(costThrough('2026-10-10T00:00:00Z'), { json: usage([{ start: '2026-10-12T00:00:00Z', rows: [row({ output_tokens: 1_000_000 })] }]) });
      const snapshot = await claudePlatformAdapter.fetchSnapshot(ctx);
      expect(ctx.calls[1]?.url).toContain('bucket_width=1d');
      expect(ctx.calls[1]?.url).toContain('ending_at=2026-11-01T00:00:00.000Z');
      expect(snapshot.windows[0]?.label).toBe('이번달 (UTC) · 확정 $23.62 + 미반영 구간 추정 $10.00');
    });
  });

  describe('recurring credit cycle (cycleDay)', () => {
    const emptyDays = (endingAt: string) => ({ data: [{ starting_at: '2026-10-17T00:00:00Z', ending_at: endingAt, results: [{ amount: '20000', currency: 'USD' }] }], has_more: false, next_page: null });
    const run = async (now: string, settings: Record<string, unknown>, json: unknown = emptyDays(now)) => {
      const ctx = makeCtx({ provider: 'claude_platform', now: new Date(now), providerSettings: { apiKey: 'k', monthlyLimitUsd: 200, ...settings }, routes: [{ match: COST, reply: { json } }] });
      const snapshot = await claudePlatformAdapter.fetchSnapshot(ctx);
      return { snapshot, url: ctx.calls.find((call) => call.url.startsWith(COST))?.url ?? '' };
    };

    it('on 2026-11-16 measures 10-17..11-17, shows the spent credit and resets on the 17th', async () => {
      const { snapshot, url } = await run('2026-11-16T00:00:00Z', { cycleDay: 17 });
      expect(url).toContain('starting_at=2026-10-17T00:00:00.000Z');
      expect(url).toContain('ending_at=2026-11-17T00:00:00.000Z');
      expect(snapshot.windows[0]).toMatchObject({ usedAmount: 200, usedPercent: 100, resetsAt: '2026-11-17T00:00:00.000Z', windowSeconds: 31 * 86400, label: '이번 주기 (매달 17일, UTC)' });
      expect(snapshot.balance).toMatchObject({ amount: 0, limit: 200, resetsAt: '2026-11-17T00:00:00.000Z' });
    });

    it('on 2026-11-17 starts a fresh cycle 11-17..12-17 with the full credit', async () => {
      const { snapshot, url } = await run('2026-11-17T00:00:00Z', { cycleDay: 17 });
      expect(url).toBe(''); // no completed UTC day in the new cycle yet
      expect(snapshot.windows[0]).toMatchObject({ usedAmount: 0, resetsAt: '2026-12-17T00:00:00.000Z', windowSeconds: 30 * 86400 });
      expect(snapshot.balance).toMatchObject({ amount: 200, resetsAt: '2026-12-17T00:00:00.000Z' });
    });

    it('handles month-length and year edges', async () => {
      const jan31 = await run('2026-01-31T00:00:00Z', { cycleDay: 28 });
      expect(jan31.url).toContain('starting_at=2026-01-28T00:00:00.000Z');
      expect(jan31.url).toContain('ending_at=2026-02-28T00:00:00.000Z');
      const feb = await run('2026-02-10T00:00:00Z', { cycleDay: 28 });
      expect(feb.url).toContain('starting_at=2026-01-28T00:00:00.000Z');
      expect(feb.snapshot.windows[0]?.resetsAt).toBe('2026-02-28T00:00:00.000Z');
      const newYear = await run('2026-01-05T00:00:00Z', { cycleDay: 17 });
      expect(newYear.url).toContain('starting_at=2025-12-17T00:00:00.000Z');
      expect(newYear.snapshot.windows[0]?.resetsAt).toBe('2026-01-17T00:00:00.000Z');
    });

    it('lets a grant span that covers today win over the cycle', async () => {
      const { snapshot, url } = await run('2026-11-05T00:00:00Z', { cycleDay: 17, grantStart: '2026-10-27', grantEnd: '2026-11-19' });
      expect(url).toContain('starting_at=2026-10-27T00:00:00.000Z');
      expect(snapshot.windows[0]?.label).toContain('부여 기간');
    });

    it('uses the cycle, not the calendar month, once the grant end day (exclusive) is reached', async () => {
      const { snapshot, url } = await run('2026-11-16T00:00:00Z', { cycleDay: 17, grantStart: '2026-10-17', grantEnd: '2026-11-16' });
      expect(url).toContain('starting_at=2026-10-17T00:00:00.000Z');
      expect(snapshot.windows[0]?.resetsAt).toBe('2026-11-17T00:00:00.000Z');
    });

    it('keeps the calendar month when cycleDay is unset or invalid', async () => {
      for (const cycleDay of [undefined, 0, 29, 17.5]) {
        const { url } = await run('2026-11-16T00:00:00Z', { cycleDay });
        expect(url).toContain('starting_at=2026-11-01T00:00:00.000Z');
      }
    });

    it('defaults the Claude Platform settings to the 17th and a $200 credit; OpenAI Platform defaults to the 30th; other providers have no cycleDay', () => {
      const providers = defaultSettings().providers;
      expect(providers.claude_platform).toMatchObject({ cycleDay: 17, monthlyLimitUsd: 200 });
      expect(providers.openai_platform.cycleDay).toBe(30);
      expect(providers.openrouter.cycleDay).toBeUndefined();
    });
  });
});
