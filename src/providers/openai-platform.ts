import type { HttpResult, ProviderAdapter, ProviderSnapshot, UsageWindow } from './types';
import {
  baseSnapshot,
  errorSnapshot,
  errorToSnapshot,
  isRecord,
  num,
  retryAtFromHeaders,
  statusFromHttp,
} from './util';

// Organization Costs API: https://developers.openai.com/api/reference/typescript/resources/admin/subresources/organization/subresources/usage/methods/costs
// GET /v1/organization/costs, GET-only. Requires an Admin API key (sk-admin-...) sent as a Bearer token;
// Admin keys cannot be used for other endpoints. Buckets are UTC days (bucket_width=1d is the only width).
const COSTS_URL = 'https://api.openai.com/v1/organization/costs';
const MAX_PAGES = 3;
const DAY_MS = 86_400_000;
const PAGE_LIMIT = 60;

interface DayCost {
  /** UTC day start, ms. */
  startMs: number;
  usd: number;
}

/** Top-up day of `month` (0-based, may overflow into adjacent years); a day past the month's end lands on its last day. */
function topUpMs(year: number, month: number, day: number): number {
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return Date.UTC(year, month, Math.min(day, lastDay));
}

/** Credit cycle in UTC: [top-up day this month, top-up day next month), or the previous cycle before the top-up day. cycleDay unset/invalid = calendar month. */
function cycleBounds(cycleDay: number | undefined, now: Date): { start: Date; next: Date } {
  const day = cycleDay !== undefined && Number.isInteger(cycleDay) && cycleDay >= 1 && cycleDay <= 31 ? cycleDay : 1;
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth() + (now.getTime() >= topUpMs(year, now.getUTCMonth(), day) ? 0 : -1);
  return { start: new Date(topUpMs(year, month, day)), next: new Date(topUpMs(year, month + 1, day)) };
}

/** Start of the current week (UTC) for the configured week start (0 = Sunday, 1 = Monday). */
function utcWeekStart(now: Date, weekStart: 0 | 1): Date {
  const dayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const back = (now.getUTCDay() - weekStart + 7) % 7;
  return new Date(dayStart - back * DAY_MS);
}

/** Reads one page strictly; any unexpected shape or non-USD amount fails instead of guessing. */
function parseBuckets(res: HttpResult): DayCost[] | undefined {
  if (!isRecord(res.json) || !Array.isArray(res.json.data)) return undefined;
  const days: DayCost[] = [];
  for (const bucket of res.json.data) {
    if (!isRecord(bucket) || !Array.isArray(bucket.results)) return undefined;
    const startSec = num(bucket.start_time);
    if (startSec === undefined) return undefined;
    let usd = 0;
    for (const item of bucket.results) {
      if (!isRecord(item) || !isRecord(item.amount)) return undefined;
      const value = num(item.amount.value);
      if (value === undefined) return undefined;
      if (typeof item.amount.currency !== 'string' || item.amount.currency.toLowerCase() !== 'usd') return undefined;
      usd += value;
    }
    days.push({ startMs: startSec * 1000, usd });
  }
  return days;
}

const isoDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const sum = (days: DayCost[]): number => days.reduce((total, day) => total + day.usd, 0);

/** The API's own rejection text, shortened and stripped of any key fragment it echoes back. */
function rejectionReason(res: HttpResult): string {
  const body = isRecord(res.json) ? res.json : undefined;
  const error = body?.error;
  const message = isRecord(error) && typeof error.message === 'string' ? error.message
    : typeof error === 'string' ? error
    : res.text;
  const text = message.replace(/sk-[A-Za-z0-9_*.-]+/g, 'sk-••••').replace(/\s+/g, ' ').trim();
  return text ? ': ' + text.slice(0, 160) : ': (응답 본문 없음)';
}

function httpError(res: HttpResult, now: Date, previous?: ProviderSnapshot): ProviderSnapshot | null {
  const status = statusFromHttp(res);
  if (!status) return null;
  const message = status === 'auth_required'
    ? `키가 거부되었습니다(HTTP ${res.status}). 비용 조회에는 Admin API 키(sk-admin-...)가 필요합니다. 일반 프로젝트 키는 사용할 수 없습니다${rejectionReason(res)}`
    : status === 'rate_limited' ? '요청 제한' : `비용 조회 실패 (HTTP ${res.status})${rejectionReason(res)}`;
  return errorSnapshot('openai_platform', now, status, message, previous, retryAtFromHeaders(res, now));
}

export const openaiPlatformAdapter: ProviderAdapter = {
  id: 'openai_platform',
  async fetchSnapshot(ctx) {
    try {
      const now = ctx.now();
      const apiKey = ctx.providerSettings.apiKey;
      if (!apiKey) return errorSnapshot('openai_platform', now, 'not_configured', 'Admin API key required', ctx.previous);
      // Unset means "unknown": no limit, no remaining credit. It is never defaulted to a guessed amount.
      const creditUsd = ctx.providerSettings.monthlyLimitUsd !== undefined && ctx.providerSettings.monthlyLimitUsd > 0
        ? ctx.providerSettings.monthlyLimitUsd : undefined;
      const projectId = ctx.providerSettings.projectId?.trim();
      // Billing cycle runs from one credit top-up day to the next (UTC); unset = the 1st. Nothing carries over in this model.
      const cycleDay = ctx.providerSettings.cycleDay;
      const { start, next } = cycleBounds(cycleDay, now);
      const weekStart = utcWeekStart(now, ctx.settings.weekStart);
      const fetchStart = new Date(Math.min(start.getTime(), weekStart.getTime()));

      const days: DayCost[] = [];
      let page: string | undefined;
      for (let request = 0; request < MAX_PAGES; request += 1) {
        const url = `${COSTS_URL}?start_time=${fetchStart.getTime() / 1000}&end_time=${next.getTime() / 1000}&bucket_width=1d&limit=${PAGE_LIMIT}`
          + (projectId ? `&project_ids=${encodeURIComponent(projectId)}` : '')
          + (page ? `&page=${encodeURIComponent(page)}` : '');
        const res = await ctx.get(url, {
          headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
          credentials: 'omit',
        });
        const failure = httpError(res, now, ctx.previous);
        if (failure) return failure;
        const pageDays = parseBuckets(res);
        if (pageDays === undefined) {
          return errorSnapshot('openai_platform', now, 'schema_changed', 'invalid costs response', ctx.previous);
        }
        days.push(...pageDays);
        const more = isRecord(res.json) && res.json.has_more === true;
        const nextPage = isRecord(res.json) && typeof res.json.next_page === 'string' ? res.json.next_page : undefined;
        if (!more || !nextPage) break;
        page = nextPage;
      }

      const monthDays = days.filter((day) => day.startMs >= start.getTime() && day.startMs < next.getTime())
        .sort((a, b) => a.startMs - b.startMs);
      const weekDays = days.filter((day) => day.startMs >= weekStart.getTime() && day.startMs < next.getTime());
      const todayMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
      const today = monthDays.find((day) => day.startMs === todayMs);
      const usedUsd = sum(monthDays);
      const resetsAt = next.toISOString();

      const monthWindow: UsageWindow = {
        kind: 'month',
        label: (cycleDay === undefined ? '이번달 (UTC)' : `이번 주기 (매달 ${cycleDay}일, UTC)`) + (creditUsd === undefined ? ' · 월 크레딧 미설정' : ''),
        unit: 'usd',
        usedAmount: usedUsd,
        ...(creditUsd !== undefined ? { limitAmount: creditUsd, usedPercent: (usedUsd / creditUsd) * 100 } : {}),
        resetsAt,
        windowSeconds: (next.getTime() - start.getTime()) / 1000,
        periodTz: 'UTC',
      };
      const windows: UsageWindow[] = [
        // A day with no bucket yet is left out (shown as "-"), never reported as $0.
        ...(today ? [{ kind: 'day' as const, label: '오늘 (UTC)', unit: 'usd' as const, usedAmount: today.usd, periodTz: 'UTC' as const }] : []),
        { kind: 'week', label: '이번주 (UTC)', unit: 'usd', usedAmount: sum(weekDays), periodTz: 'UTC' },
        monthWindow,
        // Daily trend rides in ordinary windows (no resetsAt), so the phone relay's payload schema is unchanged.
        ...monthDays.map((day): UsageWindow => ({ kind: 'daily_cost', label: isoDay(day.startMs), unit: 'usd', usedAmount: day.usd, periodTz: 'UTC' })),
      ];
      return {
        ...baseSnapshot('openai_platform', now),
        windows,
        ...(creditUsd !== undefined
          ? { balance: { amount: Math.max(0, creditUsd - usedUsd), unit: 'usd' as const, label: '남은 크레딧', limit: creditUsd, resetsAt } }
          : {}),
      };
    } catch (error) {
      return errorToSnapshot('openai_platform', ctx.now(), error, ctx.previous);
    }
  },
};
