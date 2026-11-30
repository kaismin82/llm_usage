import { describe, expect, it } from 'vitest';
import { openaiPlatformAdapter } from '../src/providers/openai-platform';
import { makeCtx as makeBaseCtx } from './helpers';
import { defaultSettings } from '../src/core/settings';

// Default settings carry the owner's cycleDay (30); the suites above exercise the calendar month unless a test opts in.
const makeCtx = (opts: Parameters<typeof makeBaseCtx>[0]) => makeBaseCtx({ ...opts, providerSettings: { cycleDay: undefined, ...opts.providerSettings } });

const COSTS = 'https://api.openai.com/v1/organization/costs';
// 2026-11-16 is a Monday (UTC); the month started on a Sunday, so the week starts inside the month.
const NOW = new Date('2026-11-16T09:30:00Z');
const sec = (iso: string): number => Date.parse(iso) / 1000;

function bucket(day: string, values: number[], currency = 'usd') {
  return {
    object: 'bucket',
    start_time: sec(day + 'T00:00:00Z'),
    end_time: sec(day + 'T00:00:00Z') + 86400,
    results: values.map((value) => ({ object: 'organization.costs.result', amount: { value, currency } })),
  };
}
const body = (data: unknown[], extra: Record<string, unknown> = {}) => ({ object: 'page', data, has_more: false, next_page: null, ...extra });

function ctxFor(reply: unknown, providerSettings: Record<string, unknown> = { apiKey: 'sk-admin-test' }, status = 200) {
  return makeCtx({ provider: 'openai_platform', now: NOW, providerSettings, routes: [{ match: COSTS, reply: { status, json: reply } }] });
}

describe('openaiPlatformAdapter', () => {
  it('requires an admin key before any request', async () => {
    const ctx = makeCtx({ provider: 'openai_platform', routes: [] });
    expect(await openaiPlatformAdapter.fetchSnapshot(ctx)).toMatchObject({ status: 'not_configured' });
    expect(ctx.calls).toHaveLength(0);
  });

  it('sums the UTC month, exposes today/week/daily trend and leaves credit unknown when unset', async () => {
    const ctx = ctxFor(body([
      bucket('2026-11-01', [1.5, 0.5]),
      bucket('2026-11-02', [2]),
      bucket('2026-11-15', [3]),
      bucket('2026-11-16', [0.25]),
    ]));
    const snapshot = await openaiPlatformAdapter.fetchSnapshot(ctx);

    const url = ctx.calls[0].url;
    expect(url).toContain('start_time=' + sec('2026-11-01T00:00:00Z'));
    expect(url).toContain('end_time=' + sec('2026-12-01T00:00:00Z'));
    expect(url).toContain('bucket_width=1d');
    expect(ctx.calls[0].init?.headers).toMatchObject({ Authorization: 'Bearer sk-admin-test' });
    expect(ctx.calls[0].init?.credentials).toBe('omit');
    expect(snapshot.status).toBe('ok');
    const byKind = (kind: string) => snapshot.windows.filter((window) => window.kind === kind);
    expect(byKind('month')[0]).toMatchObject({ unit: 'usd', usedAmount: 7.25, resetsAt: '2026-12-01T00:00:00.000Z', periodTz: 'UTC' });
    expect(byKind('month')[0].limitAmount).toBeUndefined();
    expect(byKind('month')[0].label).toContain('미설정');
    expect(byKind('day')[0].usedAmount).toBe(0.25);
    expect(byKind('week')[0].usedAmount).toBe(0.25);
    expect(byKind('daily_cost').map((window) => [window.label, window.usedAmount])).toEqual([
      ['2026-11-01', 2], ['2026-11-02', 2], ['2026-11-15', 3], ['2026-11-16', 0.25],
    ]);
    expect(byKind('daily_cost').every((window) => window.resetsAt === undefined)).toBe(true);
    expect(snapshot.balance).toBeUndefined();
  });

  it('computes remaining credit only from a configured monthly credit', async () => {
    const snapshot = await openaiPlatformAdapter.fetchSnapshot(
      ctxFor(body([bucket('2026-11-03', [40])]), { apiKey: 'k', monthlyLimitUsd: 100 }),
    );
    const month = snapshot.windows.find((window) => window.kind === 'month');
    expect(month).toMatchObject({ usedAmount: 40, limitAmount: 100, usedPercent: 40 });
    expect(month?.label).not.toContain('미설정');
    expect(snapshot.balance).toMatchObject({ amount: 60, unit: 'usd', limit: 100, resetsAt: '2026-12-01T00:00:00.000Z' });
    const over = await openaiPlatformAdapter.fetchSnapshot(
      ctxFor(body([bucket('2026-11-03', [130])]), { apiKey: 'k', monthlyLimitUsd: 100 }),
    );
    expect(over.balance?.amount).toBe(0);
  });

  it('does not invent a today value when there is no bucket for today', async () => {
    const snapshot = await openaiPlatformAdapter.fetchSnapshot(ctxFor(body([bucket('2026-11-15', [1])])));
    expect(snapshot.windows.some((window) => window.kind === 'day')).toBe(false);
  });

  it('keeps previous-month days out of the month total but inside the week when the week straddles the month start', async () => {
    const ctx = makeCtx({
      provider: 'openai_platform', now: new Date('2026-12-02T10:00:00Z'), providerSettings: { apiKey: 'k' },
      routes: [{ match: COSTS, reply: { json: body([bucket('2026-11-30', [5]), bucket('2026-12-01', [1]), bucket('2026-12-02', [2])]) } }],
    });
    const snapshot = await openaiPlatformAdapter.fetchSnapshot(ctx);
    expect(ctx.calls[0].url).toContain('start_time=' + sec('2026-11-30T00:00:00Z'));
    expect(snapshot.windows.find((window) => window.kind === 'month')?.usedAmount).toBe(3);
    expect(snapshot.windows.find((window) => window.kind === 'week')?.usedAmount).toBe(8);
  });

  describe('recurring credit cycle (cycleDay)', () => {
    const run = async (nowIso: string, cycleDay: number | undefined) => {
      const ctx = makeCtx({
        provider: 'openai_platform', now: new Date(nowIso), providerSettings: { apiKey: 'k', monthlyLimitUsd: 100, cycleDay },
        routes: [{ match: COSTS, reply: { json: body([]) } }],
      });
      const snapshot = await openaiPlatformAdapter.fetchSnapshot(ctx);
      return { url: ctx.calls[0].url, month: snapshot.windows.find((window) => window.kind === 'month') };
    };

    it('defaults to the 30th for OpenAI Platform', () => {
      expect(defaultSettings().providers.openai_platform.cycleDay).toBe(30);
    });

    it('resets on the 30th: before it the cycle began last month, from it the cycle ends next month', async () => {
      const before = await run('2026-11-29T12:00:00Z', 30);
      expect(before.url).toContain('start_time=' + sec('2026-10-30T00:00:00Z'));
      expect(before.month?.resetsAt).toBe('2026-11-30T00:00:00.000Z');
      const on = await run('2026-11-30T00:00:00Z', 30);
      expect(on.url).toContain('start_time=' + sec('2026-11-30T00:00:00Z'));
      expect(on.month?.resetsAt).toBe('2026-12-30T00:00:00.000Z');
      expect(on.month?.label).toContain('30');
    });

    it('lands on the last day of months shorter than the cycle day', async () => {
      const feb = await run('2026-02-10T00:00:00Z', 30);
      expect(feb.url).toContain('start_time=' + sec('2026-01-30T00:00:00Z'));
      expect(feb.month?.resetsAt).toBe('2026-02-28T00:00:00.000Z');
      const afterFeb = await run('2026-02-28T00:00:00Z', 30);
      expect(afterFeb.month?.resetsAt).toBe('2026-03-30T00:00:00.000Z');
      const newYear = await run('2027-01-05T00:00:00Z', 30);
      expect(newYear.url).toContain('start_time=' + sec('2026-12-30T00:00:00Z'));
      expect(newYear.month?.resetsAt).toBe('2027-01-30T00:00:00.000Z');
    });

    it('keeps the calendar month when cycleDay is unset or invalid', async () => {
      for (const cycleDay of [undefined, 0, 32, 17.5]) {
        const { month } = await run('2026-11-16T00:00:00Z', cycleDay);
        expect(month?.resetsAt).toBe('2026-12-01T00:00:00.000Z');
      }
    });
  });

  it('scopes to a project and follows pagination', async () => {
    const ctx = makeCtx({
      provider: 'openai_platform', now: NOW, providerSettings: { apiKey: 'k', projectId: 'proj_abc' },
      routes: [
        { match: /page=pg2/, reply: { json: body([bucket('2026-11-02', [2])]) } },
        { match: COSTS, reply: { json: body([bucket('2026-11-01', [1])], { has_more: true, next_page: 'pg2' }) } },
      ],
    });
    const snapshot = await openaiPlatformAdapter.fetchSnapshot(ctx);
    expect(ctx.calls).toHaveLength(2);
    expect(ctx.calls[0].url).toContain('project_ids=proj_abc');
    expect(snapshot.windows.find((window) => window.kind === 'month')?.usedAmount).toBe(3);
  });

  it('maps rejections to auth_required without echoing key fragments and keeps previous data', async () => {
    const ok = await openaiPlatformAdapter.fetchSnapshot(ctxFor(body([bucket('2026-11-01', [1])])));
    const ctx = makeCtx({
      provider: 'openai_platform', now: NOW, providerSettings: { apiKey: 'k' }, previous: ok,
      routes: [{ match: COSTS, reply: { status: 401, json: { error: { message: 'Incorrect API key provided: sk-admin-abcd****wxyz.' } } } }],
    });
    const failed = await openaiPlatformAdapter.fetchSnapshot(ctx);
    expect(failed.status).toBe('auth_required');
    expect(failed.error?.message).toContain('Admin API 키');
    expect(failed.error?.message).not.toContain('abcd');
    expect(failed.windows).toEqual(ok.windows);
    expect((await openaiPlatformAdapter.fetchSnapshot(ctxFor({}, { apiKey: 'k' }, 429))).status).toBe('rate_limited');
  });

  it('flags an unrecognised or non-USD response instead of reporting zero', async () => {
    expect(await openaiPlatformAdapter.fetchSnapshot(ctxFor({ nope: true }))).toMatchObject({ status: 'schema_changed', windows: [] });
    expect((await openaiPlatformAdapter.fetchSnapshot(ctxFor(body([bucket('2026-11-01', [1], 'eur')])))).status).toBe('schema_changed');
  });
});
