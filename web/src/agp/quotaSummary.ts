import type { Account } from './types';

export interface QuotaWindowInfo {
  percentage: number;
  resetTime: string;
  resetMs: number | null;
  remainingText: string | null;
}

export interface SoonestWeeklyReset {
  groupId: QuotaGroupSummaryRow['id'];
  groupLabel: string;
  percentage: number;
  resetTime: string;
  resetMs: number;
  remainingMs: number;
  remainingText: string;
}

export interface QuotaGroupSummaryRow {
  id: 'gemini' | 'argon' | 'third_party';
  label: string;
  modelsHint: string;
  fiveHour: QuotaWindowInfo | null;
  weekly: QuotaWindowInfo | null;
  compactText: string;
  lowestPercentage: number;
}

export interface DisplayQuotaModelRow {
  modelId: string;
  displayName: string;
  percentage: number;
  resetTime: string;
}

export interface AccountQuotaSummary {
  tierLabel: string;
  hasNeon: boolean;
  hasArgon: boolean;
  hasHydrogen: boolean;
  groups: QuotaGroupSummaryRow[];
  models: DisplayQuotaModelRow[];
  soonestWeeklyReset: SoonestWeeklyReset | null;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const MINUTE_MS = 60_000;

export function shortQuotaGroupLabel(groupId: QuotaGroupSummaryRow['id']): string {
  if (groupId === 'third_party') return 'Claude / GPT';
  if (groupId === 'argon') return 'Argon';
  return 'Gemini';
}

export function parseResetTimestampMs(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return null;
  const ms = typeof value === 'number' ? (value < 1e12 ? value * 1000 : value) : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

export function formatRemainingDuration(
  resetTime: string | number | null | undefined,
  nowMs = Date.now(),
): string | null {
  const resetMs = parseResetTimestampMs(resetTime);
  if (resetMs === null) return null;
  const diffMs = resetMs - nowMs;
  if (diffMs <= 0) return 'сброс';
  const days = Math.floor(diffMs / DAY_MS);
  const hours = Math.floor((diffMs % DAY_MS) / HOUR_MS);
  const minutes = Math.floor((diffMs % HOUR_MS) / MINUTE_MS);
  if (days > 0) return hours > 0 ? `${days}д ${hours}ч` : `${days}д`;
  if (hours > 0) return minutes > 0 ? `${hours}ч ${minutes}м` : `${hours}ч`;
  if (minutes > 0) return `${minutes}м`;
  return '<1м';
}

function buildWindowInfo(percentage: number, resetTime: string, nowMs: number): QuotaWindowInfo {
  const normalizedReset = resetTime || '';
  const resetMs = parseResetTimestampMs(normalizedReset);
  return {
    percentage,
    resetTime: normalizedReset,
    resetMs,
    remainingText: resetMs === null ? null : formatRemainingDuration(resetMs, nowMs),
  };
}

const HIDDEN_MODEL_PATTERNS = [
  /^gemini-2\.5-/i,
  /^gemini-2\.0-/i,
  /^gemini-3\.1-flash-lite$/i,
  /-tiered(?:-|$)/i,
  /-sonar$/i,
  /-disabled$/i,
  /^chat_/i,
  /^tab_/i,
];

function toPercentage(fraction: number): number {
  if (!Number.isFinite(fraction)) return 0;
  return Math.max(0, Math.min(100, Math.floor(fraction * 100)));
}

function classifyQuotaGroup(text: string): QuotaGroupSummaryRow['id'] | null {
  if (/3p|claude|gpt/.test(text)) return 'third_party';
  if (text.includes('argon')) return 'argon';
  if (text.includes('gemini')) return 'gemini';
  return null;
}

function findLowestModelWindow(
  models: NonNullable<Account['quota']>['models'],
  predicate: (modelId: string) => boolean,
  nowMs: number,
): QuotaWindowInfo | null {
  let best: QuotaWindowInfo | null = null;
  for (const [modelId, info] of Object.entries(models)) {
    if (!predicate(modelId.toLowerCase()) || !Number.isFinite(info.percentage)) continue;
    const pct = Math.max(0, Math.min(100, Math.floor(info.percentage)));
    if (!best || pct < best.percentage || (pct === best.percentage && info.resetTime < best.resetTime)) {
      best = buildWindowInfo(pct, info.resetTime || '', nowMs);
    }
  }
  return best;
}

function formatCompactWindows(fiveHour: QuotaWindowInfo | null, weekly: QuotaWindowInfo | null): string {
  const parts: string[] = [];
  if (fiveHour) parts.push(`5ч ${fiveHour.percentage}%`);
  if (weekly) {
    parts.push(
      weekly.remainingText
        ? `Нед ${weekly.percentage}% (${weekly.remainingText})`
        : `Нед ${weekly.percentage}%`,
    );
  }
  return parts.join(' · ') || '—';
}

function findSoonestWeeklyReset(
  groups: QuotaGroupSummaryRow[],
  nowMs: number,
): SoonestWeeklyReset | null {
  const weeklyCandidates: SoonestWeeklyReset[] = [];
  for (const group of groups) {
    const weekly = group.weekly;
    if (!weekly || weekly.resetMs === null) continue;
    weeklyCandidates.push({
      groupId: group.id,
      groupLabel: group.label,
      percentage: weekly.percentage,
      resetTime: weekly.resetTime,
      resetMs: weekly.resetMs,
      remainingMs: Math.max(0, weekly.resetMs - nowMs),
      remainingText: weekly.remainingText ?? 'сброс',
    });
  }
  if (weeklyCandidates.length === 0) return null;

  const rankCandidate = (item: SoonestWeeklyReset): number => {
    const isFuture = item.resetMs > nowMs;
    if (isFuture && item.percentage > 0) return 0;
    if (isFuture) return 1;
    return 2;
  };

  weeklyCandidates.sort(
    (a, b) =>
      rankCandidate(a) - rankCandidate(b) ||
      a.resetMs - b.resetMs ||
      b.percentage - a.percentage,
  );
  return weeklyCandidates[0] ?? null;
}

function buildGroupRow(
  id: QuotaGroupSummaryRow['id'],
  label: string,
  modelsHint: string,
  fiveHour: QuotaWindowInfo | null,
  weekly: QuotaWindowInfo | null,
): QuotaGroupSummaryRow | null {
  if (!fiveHour && !weekly) return null;
  const candidates = [fiveHour?.percentage, weekly?.percentage].filter(
    (v): v is number => typeof v === 'number' && Number.isFinite(v),
  );
  const lowestPercentage = candidates.length > 0 ? Math.min(...candidates) : 0;
  return {
    id,
    label,
    modelsHint,
    fiveHour,
    weekly,
    compactText: `${label}: ${formatCompactWindows(fiveHour, weekly)}`,
    lowestPercentage,
  };
}

export function listDisplayQuotaModels(quota: Account['quota']): DisplayQuotaModelRow[] {
  if (!quota?.models) return [];
  const entries = Object.entries(quota.models);
  const filtered = entries.filter(
    ([modelId]) => !HIDDEN_MODEL_PATTERNS.some((pattern) => pattern.test(modelId)),
  );
  const source = filtered.length > 0 ? filtered : entries.filter(([id]) => !id.endsWith('-sonar') && !id.endsWith('-disabled'));

  const rankModel = (modelId: string): number => {
    const id = modelId.toLowerCase();
    if (id.startsWith('gemini-4-neon-xhigh')) return 5;
    if (id.startsWith('gemini-4-neon-high')) return 6;
    if (id.startsWith('gemini-4-neon-medium')) return 7;
    if (id.startsWith('gemini-4-neon-low')) return 8;
    if (id.startsWith('gemini-4-neon')) return 9;
    if (id.startsWith('gemini-4-argon-high')) return 10;
    if (id.startsWith('gemini-4-argon-medium')) return 11;
    if (id.startsWith('gemini-4-argon-low')) return 12;
    if (id.startsWith('gemini-4-argon')) return 15;
    if (id.startsWith('gemini-4-hydrogen-xhigh')) return 20;
    if (id.startsWith('gemini-4-hydrogen-high')) return 21;
    if (id.startsWith('gemini-4-hydrogen-medium')) return 22;
    if (id.startsWith('gemini-4-hydrogen-low')) return 23;
    if (id.startsWith('gemini-4-hydrogen')) return 25;
    if (id.startsWith('gemini-3.8-flash-high')) return 30;
    if (id.startsWith('gemini-3.8-flash-medium')) return 31;
    if (id.startsWith('gemini-3.8-flash-low')) return 32;
    if (id.startsWith('gemini-3')) return 35;
    if (id.startsWith('claude-opus-5-5')) return 40;
    if (id.startsWith('claude-sonnet-5-5')) return 41;
    if (id.startsWith('claude-')) return 45;
    if (id.startsWith('gpt-')) return 50;
    return 90;
  };

  return source
    .map(([modelId, info]) => ({
      modelId,
      displayName: info.display_name || modelId,
      percentage: Math.floor(info.percentage),
      resetTime: info.resetTime || '',
    }))
    .sort((a, b) => rankModel(a.modelId) - rankModel(b.modelId) || a.modelId.localeCompare(b.modelId));
}

export function summarizeAccountQuota(
  quota: Account['quota'],
  nowMs = Date.now(),
): AccountQuotaSummary | null {
  if (!quota) return null;
  const models = quota.models ?? {};
  const modelKeys = Object.keys(models).map((k) => k.toLowerCase());
  const hasNeonModel = modelKeys.some((k) => k.startsWith('gemini-4-neon') && !k.endsWith('-disabled'));
  const hasArgonModel = modelKeys.some((k) => k.startsWith('gemini-4-argon') && !k.endsWith('-disabled'));
  const hasHydrogenModel = modelKeys.some(
    (k) => k.startsWith('gemini-4-hydrogen') && !k.endsWith('-sonar') && !k.endsWith('-disabled'),
  );

  let gemini5h: QuotaWindowInfo | null = null;
  let geminiWeekly: QuotaWindowInfo | null = null;
  let argon5h: QuotaWindowInfo | null = null;
  let argonWeekly: QuotaWindowInfo | null = null;
  let thirdParty5h: QuotaWindowInfo | null = null;
  let thirdPartyWeekly: QuotaWindowInfo | null = null;

  for (const group of quota.quota_groups ?? []) {
    const groupName = group.display_name.toLowerCase();
    for (const bucket of group.buckets ?? []) {
      const bucketId = (bucket.bucket_id || '').toLowerCase();
      const win = (bucket.window || '').toLowerCase();
      const info = buildWindowInfo(toPercentage(bucket.remaining_fraction), bucket.reset_time || '', nowMs);

      const pool = classifyQuotaGroup(bucketId) ?? classifyQuotaGroup(groupName);
      if (pool === 'argon') {
        if (win === '5h') argon5h = info;
        else argonWeekly = info;
      } else if (pool === 'third_party') {
        if (win === '5h') thirdParty5h = info;
        else if (win === 'weekly') thirdPartyWeekly = info;
      } else if (pool === 'gemini') {
        if (win === '5h') gemini5h = info;
        else if (win === 'weekly') geminiWeekly = info;
      }
    }
  }

  if (!gemini5h && !geminiWeekly) {
    gemini5h = findLowestModelWindow(
      models,
      (id) =>
        id.startsWith('gemini-') &&
        !id.includes('argon') &&
        !id.includes('image') &&
        !id.endsWith('-sonar') &&
        !id.startsWith('gemini-2.5-'),
      nowMs,
    );
  }
  if (!argonWeekly && hasArgonModel) {
    argonWeekly = findLowestModelWindow(models, (id) => id.startsWith('gemini-4-argon'), nowMs);
  }
  if (!thirdParty5h && !thirdPartyWeekly) {
    thirdParty5h = findLowestModelWindow(models, (id) => id.includes('claude') || id.includes('gpt'), nowMs);
  }

  const hasNeon = hasNeonModel;
  const hasArgon = Boolean(argonWeekly || argon5h || hasArgonModel);
  const hasHydrogen = hasHydrogenModel;

  const geminiLabel = hasNeon && hasHydrogen
    ? 'Gemini (Neon / Hydrogen / 3.8)'
    : hasHydrogen
      ? 'Gemini (Hydrogen / 3.8)'
      : 'Gemini (3.8 Flash)';
  const geminiModelsHint = hasNeon && hasHydrogen
    ? 'Gemini 4 Neon, Gemini 4 Hydrogen, Gemini 3.8 Flash'
    : hasHydrogen
      ? 'Gemini 4 Hydrogen, Gemini 3.8 Flash'
      : 'Gemini 3.8 Flash';
  const claudeModelsHint = modelKeys.some((k) => k.includes('5-5'))
    ? 'Claude 5.5, GPT-OSS 120B'
    : 'Claude 4.6, GPT-OSS 120B';

  const groups = [
    buildGroupRow('gemini', geminiLabel, geminiModelsHint, gemini5h, geminiWeekly),
    hasArgon ? buildGroupRow('argon', 'Gemini 4 Argon', 'Gemini 4 Argon (Low / Medium / High)', argon5h, argonWeekly) : null,
    buildGroupRow('third_party', 'Claude / GPT', claudeModelsHint, thirdParty5h, thirdPartyWeekly),
  ].filter((row): row is QuotaGroupSummaryRow => row !== null);

  const baseTier = quota.subscription_tier ?? 'Квота по группам';
  const capabilityTags = [hasNeon ? 'Neon' : null, hasArgon ? 'Argon' : null, hasHydrogen ? 'Hydrogen' : null].filter(Boolean);
  const tierLabel = capabilityTags.length > 0 ? `${baseTier} · ${capabilityTags.join(' + ')}` : baseTier;

  return {
    tierLabel,
    hasNeon,
    hasArgon,
    hasHydrogen,
    groups,
    models: listDisplayQuotaModels(quota),
    soonestWeeklyReset: findSoonestWeeklyReset(groups, nowMs),
  };
}

export function compareAccountsByWeeklyReset(
  left: Pick<Account, 'id' | 'email' | 'disabled' | 'quota'>,
  right: Pick<Account, 'id' | 'email' | 'disabled' | 'quota'>,
  nowMs = Date.now(),
): number {
  const rankAccount = (acc: Pick<Account, 'disabled' | 'quota'>) => {
    const soonest = summarizeAccountQuota(acc.quota, nowMs)?.soonestWeeklyReset ?? null;
    if (acc.disabled) return { tier: 3, resetMs: soonest?.resetMs ?? Number.MAX_SAFE_INTEGER, percentage: soonest?.percentage ?? -1 };
    if (soonest && soonest.resetMs > nowMs && soonest.percentage > 0) {
      return { tier: 0, resetMs: soonest.resetMs, percentage: soonest.percentage };
    }
    if (soonest && soonest.resetMs > nowMs) {
      return { tier: 1, resetMs: soonest.resetMs, percentage: soonest.percentage };
    }
    return { tier: 2, resetMs: soonest?.resetMs ?? Number.MAX_SAFE_INTEGER, percentage: soonest?.percentage ?? -1 };
  };

  const a = rankAccount(left);
  const b = rankAccount(right);
  return (
    a.tier - b.tier ||
    a.resetMs - b.resetMs ||
    b.percentage - a.percentage ||
    (left.email || left.id).localeCompare(right.email || right.id)
  );
}
