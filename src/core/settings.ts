import type { AppSettings, ProviderId, ProviderSettings } from '../providers/types';
import { PROVIDER_IDS } from '../providers/types';

const MIN_INTERVALS: Record<ProviderId, number> = {
  claude: 1,
  chatgpt: 1,
  zai: 1,
  poe: 1,
  litellm: 1,
  openrouter: 1,
  claude_platform: 1,
  openai_platform: 1,
};

export function minIntervalFor(id: ProviderId): number {
  return MIN_INTERVALS[id];
}

function defaultProvider(id: ProviderId): ProviderSettings {
  return { enabled: false, intervalMin: minIntervalFor(id) };
}

export function defaultSettings(): AppSettings {
  const providers = Object.fromEntries(
    PROVIDER_IDS.map((id) => [id, defaultProvider(id)]),
  ) as Record<ProviderId, ProviderSettings>;
  providers.zai.region = 'global';
  providers.poe.usageTypeFilter = 'all';
  providers.chatgpt.showFiveHour = true;
  providers.openrouter.mode = 'key';
  providers.litellm.mode = 'user';
  providers.claude_platform.monthlyLimitUsd = 200;
  providers.claude_platform.cycleDay = 17;
  providers.openai_platform.cycleDay = 30;
  return {
    providers,
    timezone: 'Asia/Seoul',
    weekStart: 1,
    badgeMode: 'maxPercent',
    notifications: false,
    warnPercent: 70,
    criticalPercent: 90,
  };
}

export function mergeSettings(stored: Partial<AppSettings> | undefined): AppSettings {
  const base = defaultSettings();
  if (!stored) return base;
  const providers = { ...base.providers };
  for (const id of PROVIDER_IDS) {
    const merged = { ...base.providers[id], ...(stored.providers?.[id] ?? {}) };
    providers[id] = { ...merged, intervalMin: Math.max(merged.intervalMin, minIntervalFor(id)) };
  }
  return { ...base, ...stored, providers };
}
