import {
  classifyModelQuotaPool,
  classifyQuotaBucketPool,
  QUOTA_REFRESH_INTERVAL_MS,
  type QuotaPoolKind,
} from './account-lease-quota-policy';
import { normalizeModelId, type AccountLeaseTokenData } from './account-lease-token-types';

export const EARLIEST_RESET_SOFT_SESSION_CAP = 2;
export const EARLIEST_RESET_SOFT_FLOOR_PCT = 10;
export const EARLIEST_RESET_IDE_RESERVE_PCT = 20;
export const EARLIEST_RESET_RELAX_WINDOW_MS = 12 * 3_600_000;
export const EARLIEST_RESET_IDE_PENALTY_MS = 36 * 3_600_000;
export const EARLIEST_RESET_COHORT_WINDOW_MS = 6 * 3_600_000;

export interface ModelPoolQuotaInfo {
  pool: QuotaPoolKind | null;
  weeklyRemainingPct?: number;
  weeklyResetMs?: number;
  fiveHourRemainingPct?: number;
  fiveHourResetMs?: number;
  fiveHourStarted: boolean;
  effectiveRemainingPct?: number;
  isFreshQuota: boolean;
  isExhaustedZero: boolean;
}

export interface EarliestResetSelectionContext<T> {
  now: number;
  model?: string;
  nativeClientAccountId?: string | null;
  getTokenData: (accountId: string) => AccountLeaseTokenData | undefined;
  getEffectiveModelForAccount: (accountId: string) => string | undefined;
  getWorkload: (accountId: string) => number;
  getHealthScore: (accountId: string, effectiveModel: string | undefined) => number;
  candidates: Array<[string, T]>;
}

interface CandidateEval<T> {
  entry: [string, T];
  accountId: string;
  workload: number;
  healthScore: number;
  isIdeAccount: boolean;
  quota: ModelPoolQuotaInfo;
  effectiveWeeklyResetMs?: number;
  meetsFloor: boolean;
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function parseAnyResetMs(iso: string | undefined): number | undefined {
  if (!iso || typeof iso !== 'string' || !iso.trim()) return undefined;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function isFiveHourBucket(windowText: string | undefined, bucketId: string | undefined): boolean {
  return `${windowText ?? ''} ${bucketId ?? ''}`.toLowerCase().includes('5h');
}

function resolveBucketPool(
  groupDisplayName: string | undefined,
  bucketId: string | undefined,
  bucketDisplayName: string | undefined,
): QuotaPoolKind | null {
  return (
    classifyQuotaBucketPool('', bucketId ?? '') ??
    classifyQuotaBucketPool('', bucketDisplayName ?? '') ??
    classifyQuotaBucketPool(groupDisplayName ?? '', '')
  );
}

export function extractModelPoolQuotaInfo(
  token: AccountLeaseTokenData | undefined,
  effectiveModel: string | undefined,
  now: number,
): ModelPoolQuotaInfo {
  if (!token) {
    return { pool: null, fiveHourStarted: false, isFreshQuota: false, isExhaustedZero: false };
  }

  const normalizedModel = normalizeModelId(effectiveModel)?.toLowerCase();
  const pool = normalizedModel ? classifyModelQuotaPool(normalizedModel) : null;
  const refreshedAt = token.last_successful_quota_refresh_at ?? token.quota?.last_successful_refresh_at ?? 0;
  const isFreshQuota = refreshedAt > 0 && now - refreshedAt <= 2 * QUOTA_REFRESH_INTERVAL_MS;

  let weeklyRemainingPct: number | undefined;
  let weeklyResetMs: number | undefined;
  let weeklyExhaustedActive = false;

  let fiveHourRemainingPct: number | undefined;
  let fiveHourResetMs: number | undefined;
  let fiveHourExhaustedActive = false;

  if (pool && Array.isArray(token.quota?.quota_groups) && token.quota.quota_groups.length > 0) {
    for (const group of token.quota.quota_groups) {
      for (const bucket of group.buckets ?? []) {
        const bucketPool = resolveBucketPool(group.display_name, bucket.bucket_id, bucket.display_name);
        if (bucketPool !== pool || !Number.isFinite(bucket.remaining_fraction)) continue;
        const pct = Math.max(0, Math.min(100, Math.floor(bucket.remaining_fraction * 100)));
        const rawResetMs = parseAnyResetMs(bucket.reset_time);
        if (rawResetMs !== undefined && rawResetMs <= now) {
          continue; // Window already elapsed; pre-reset reading is stale.
        }
        const futureResetMs = rawResetMs;

        if (isFiveHourBucket(bucket.window, bucket.bucket_id)) {
          if (pct === 0) {
            fiveHourExhaustedActive = true;
          }
          if (
            fiveHourRemainingPct === undefined ||
            pct < fiveHourRemainingPct ||
            (pct === fiveHourRemainingPct &&
              futureResetMs !== undefined &&
              (fiveHourResetMs === undefined || futureResetMs < fiveHourResetMs))
          ) {
            fiveHourRemainingPct = pct;
            fiveHourResetMs = futureResetMs;
          }
        } else {
          if (pct === 0) {
            weeklyExhaustedActive = true;
          }
          if (
            weeklyRemainingPct === undefined ||
            pct < weeklyRemainingPct ||
            (pct === weeklyRemainingPct &&
              futureResetMs !== undefined &&
              (weeklyResetMs === undefined || futureResetMs < weeklyResetMs))
          ) {
            weeklyRemainingPct = pct;
            weeklyResetMs = futureResetMs;
          }
        }
      }
    }
  }

  let modelFallbackPct: number | undefined;
  let modelExhaustedActive = false;
  if (normalizedModel) {
    const rawPct = token.model_quotas?.[normalizedModel] ?? token.model_quotas?.[effectiveModel ?? ''];
    const rawIso = token.model_reset_times?.[normalizedModel] ?? token.model_reset_times?.[effectiveModel ?? ''];
    if (typeof rawPct === 'number' && Number.isFinite(rawPct)) {
      const rawResetMs = parseAnyResetMs(rawIso);
      if (rawResetMs === undefined || rawResetMs > now) {
        modelFallbackPct = Math.max(0, Math.min(100, Math.floor(rawPct)));
        const futureResetMs = rawResetMs;
        if (modelFallbackPct === 0) {
          modelExhaustedActive = true;
        }
        if (weeklyRemainingPct === undefined && fiveHourRemainingPct === undefined) {
          const isWeekly = pool === 'argon' || (futureResetMs !== undefined && futureResetMs - now > 24 * 3_600_000);
          if (isWeekly) {
            weeklyRemainingPct = modelFallbackPct;
            weeklyResetMs = futureResetMs;
          } else {
            fiveHourRemainingPct = modelFallbackPct;
            fiveHourResetMs = futureResetMs;
          }
        }
      }
    }
  }

  const knownPcts = [weeklyRemainingPct, fiveHourRemainingPct].filter(
    (v): v is number => v !== undefined,
  );
  const effectiveRemainingPct =
    knownPcts.length > 0 ? Math.min(...knownPcts) : modelFallbackPct;
  const fiveHourStarted =
    fiveHourRemainingPct !== undefined && fiveHourRemainingPct < 100 && fiveHourResetMs !== undefined;
  const hasBucketData = weeklyRemainingPct !== undefined || fiveHourRemainingPct !== undefined;
  const isExhaustedZero =
    isFreshQuota && (hasBucketData ? weeklyExhaustedActive || fiveHourExhaustedActive : modelExhaustedActive);

  return {
    pool,
    weeklyRemainingPct,
    weeklyResetMs,
    fiveHourRemainingPct,
    fiveHourResetMs,
    fiveHourStarted,
    effectiveRemainingPct,
    isFreshQuota,
    isExhaustedZero,
  };
}

function compareCohortCandidates<T>(left: CandidateEval<T>, right: CandidateEval<T>): number {
  if (left.quota.fiveHourStarted !== right.quota.fiveHourStarted) {
    return left.quota.fiveHourStarted ? -1 : 1;
  }
  if (left.quota.fiveHourStarted && right.quota.fiveHourStarted) {
    const left5h = left.quota.fiveHourResetMs ?? Number.POSITIVE_INFINITY;
    const right5h = right.quota.fiveHourResetMs ?? Number.POSITIVE_INFINITY;
    if (left5h !== right5h) return left5h - right5h;
  }

  const leftRem = left.quota.effectiveRemainingPct ?? Number.POSITIVE_INFINITY;
  const rightRem = right.quota.effectiveRemainingPct ?? Number.POSITIVE_INFINITY;
  if (leftRem !== rightRem) return leftRem - rightRem;

  if (Math.abs(right.healthScore - left.healthScore) > 1e-6) {
    return right.healthScore - left.healthScore;
  }

  const leftEff = left.effectiveWeeklyResetMs ?? Number.POSITIVE_INFINITY;
  const rightEff = right.effectiveWeeklyResetMs ?? Number.POSITIVE_INFINITY;
  if (leftEff !== rightEff) return leftEff - rightEff;

  if (left.workload !== right.workload) return left.workload - right.workload;
  return compareCodeUnits(left.accountId, right.accountId);
}

export function pickEarliestResetEntry<T>(
  context: EarliestResetSelectionContext<T>,
): [string, T] | null {
  const { candidates, now, nativeClientAccountId } = context;
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0];

  const evaluated: CandidateEval<T>[] = candidates.map((entry) => {
    const accountId = entry[0];
    const effectiveModel = context.getEffectiveModelForAccount(accountId) ?? context.model;
    const quota = extractModelPoolQuotaInfo(context.getTokenData(accountId), effectiveModel, now);
    const isIdeAccount = Boolean(nativeClientAccountId && accountId === nativeClientAccountId);
    const weeklyTtr = quota.weeklyResetMs !== undefined ? quota.weeklyResetMs - now : undefined;
    const inRelaxWindow = weeklyTtr !== undefined && weeklyTtr <= EARLIEST_RESET_RELAX_WINDOW_MS;
    const floorPct = isIdeAccount ? EARLIEST_RESET_IDE_RESERVE_PCT : EARLIEST_RESET_SOFT_FLOOR_PCT;
    const meetsFloor =
      quota.effectiveRemainingPct === undefined ||
      quota.effectiveRemainingPct >= floorPct ||
      inRelaxWindow;
    const effectiveWeeklyResetMs =
      quota.weeklyResetMs !== undefined
        ? quota.weeklyResetMs + (isIdeAccount ? EARLIEST_RESET_IDE_PENALTY_MS : 0)
        : undefined;

    return {
      entry,
      accountId,
      workload: context.getWorkload(accountId),
      healthScore: context.getHealthScore(accountId, effectiveModel),
      isIdeAccount,
      quota,
      effectiveWeeklyResetMs,
      meetsFloor,
    };
  });

  // 1. Proactively skip fresh 0% exhausted accounts unless every candidate is 0%.
  const nonZero = evaluated.filter((item) => !item.quota.isExhaustedZero);
  const step1 = nonZero.length > 0 ? nonZero : evaluated;

  // 2. Soft concurrency cap (2 active sessions / in-flight) with overflow.
  const underCap = step1.filter((item) => item.workload < EARLIEST_RESET_SOFT_SESSION_CAP);
  const step2 = underCap.length > 0 ? underCap : step1;

  // 3. Preferred tier (meets floor/reserve or in final 12h relax window) vs fallback tier.
  const preferredTier = step2.filter((item) => item.meetsFloor);
  const step3 = preferredTier.length > 0 ? preferredTier : step2;

  // 4. Prioritize candidates with known weekly reset deadline; apply 6h near-earliest cohort.
  const withWeekly = step3.filter((item) => item.effectiveWeeklyResetMs !== undefined);
  if (withWeekly.length === 0) {
    const nonIde = step3.filter((item) => !item.isIdeAccount);
    const poolWithoutWeekly = nonIde.length > 0 ? nonIde : step3;
    return [...poolWithoutWeekly].sort(compareCohortCandidates)[0].entry;
  }

  let minEffectiveWeekly = Number.POSITIVE_INFINITY;
  for (const item of withWeekly) {
    if (item.effectiveWeeklyResetMs! < minEffectiveWeekly) {
      minEffectiveWeekly = item.effectiveWeeklyResetMs!;
    }
  }

  const cohort = withWeekly.filter(
    (item) => item.effectiveWeeklyResetMs! <= minEffectiveWeekly + EARLIEST_RESET_COHORT_WINDOW_MS,
  );
  return [...cohort].sort(compareCohortCandidates)[0].entry;
}
