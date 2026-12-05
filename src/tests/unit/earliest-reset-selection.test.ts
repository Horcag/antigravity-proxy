import { describe, expect, it } from 'vitest';
import type { CloudQuotaGroup } from '@/modules/cloud-account/types';
import {
  extractModelPoolQuotaInfo,
  pickEarliestResetEntry,
} from '@/modules/proxy-gateway/server/account-lease-earliest-reset-policy';
import { buildAccountLeaseQuotaSnapshot } from '@/modules/proxy-gateway/server/account-lease-quota-policy';
import { AccountLeaseSelectionPolicy } from '@/modules/proxy-gateway/server/account-lease-selection-policy';
import type { AccountLeaseTokenData } from '@/modules/proxy-gateway/server/account-lease-token-types';
import { AccountPerformancePolicy } from '@/modules/proxy-gateway/server/account-performance-policy';

const NOW = Date.parse('2026-12-05T12:00:00Z');
const HOUR = 3_600_000;

function isoFromNow(offsetMs: number): string {
  return new Date(NOW + offsetMs).toISOString();
}

function makeToken(
  accountId: string,
  quotaGroups: CloudQuotaGroup[],
  options: { refreshedAgoMs?: number } = {},
): AccountLeaseTokenData {
  const quota = {
    models: {
      'gemini-4-hydrogen-medium': { percentage: 100, resetTime: isoFromNow(5 * HOUR) },
      'gemini-4-argon-medium': { percentage: 100, resetTime: isoFromNow(48 * HOUR) },
      'claude-opus-5-5-high': { percentage: 100, resetTime: isoFromNow(5 * HOUR) },
    },
    quota_groups: quotaGroups,
    last_successful_refresh_at: NOW - (options.refreshedAgoMs ?? 60_000),
  };
  const snap = buildAccountLeaseQuotaSnapshot(quota);
  return {
    account_id: accountId,
    email: `${accountId}@example.com`,
    access_token: `tok-${accountId}`,
    refresh_token: `ref-${accountId}`,
    token_type: 'Bearer',
    expires_in: 3600,
    expiry_timestamp: Math.floor(NOW / 1000) + 3600,
    quota,
    last_successful_quota_refresh_at: quota.last_successful_refresh_at,
    status: 'active',
    model_quotas: snap.modelQuotas,
    model_limits: snap.modelLimits,
    model_reset_times: snap.modelResetTimes,
    model_forwarding_rules: snap.modelForwardingRules,
  };
}

function geminiGroup(weeklyPct: number, weeklyHours: number, fiveHPct = 100, fiveHHours = 5): CloudQuotaGroup {
  return {
    display_name: 'Gemini Models',
    buckets: [
      { bucket_id: 'gemini-5h', window: '5h', remaining_fraction: fiveHPct / 100, reset_time: isoFromNow(fiveHHours * HOUR) },
      { bucket_id: 'gemini-weekly', window: 'weekly', remaining_fraction: weeklyPct / 100, reset_time: isoFromNow(weeklyHours * HOUR) },
    ],
  };
}

function claudeGroup(weeklyPct: number, weeklyHours: number, fiveHPct = 100, fiveHHours = 5): CloudQuotaGroup {
  return {
    display_name: 'Claude and GPT models',
    buckets: [
      { bucket_id: '3p-5h', window: '5h', remaining_fraction: fiveHPct / 100, reset_time: isoFromNow(fiveHHours * HOUR) },
      { bucket_id: '3p-weekly', window: 'weekly', remaining_fraction: weeklyPct / 100, reset_time: isoFromNow(weeklyHours * HOUR) },
    ],
  };
}

function argonGroup(weeklyPct: number, weeklyHours: number): CloudQuotaGroup {
  return {
    display_name: 'Gemini 4 Argon',
    buckets: [
      { bucket_id: 'gemini-argon-wtu-weekly', window: 'weekly', remaining_fraction: weeklyPct / 100, reset_time: isoFromNow(weeklyHours * HOUR) },
    ],
  };
}

function selectWith(
  tokens: AccountLeaseTokenData[],
  model: string,
  overrides: {
    nativeClientAccountId?: string | null;
    workloads?: Record<string, number>;
    healthScores?: Record<string, number>;
  } = {},
): string | null {
  const map = new Map(tokens.map((t) => [t.account_id, t]));
  const picked = pickEarliestResetEntry({
    candidates: tokens.map((t) => [t.account_id, t]),
    now: NOW,
    model,
    nativeClientAccountId: overrides.nativeClientAccountId,
    getTokenData: (id) => map.get(id),
    getEffectiveModelForAccount: () => model,
    getWorkload: (id) => overrides.workloads?.[id] ?? 0,
    getHealthScore: (id) => overrides.healthScores?.[id] ?? 0.7,
  });
  return picked?.[0] ?? null;
}

describe('earliest-reset (EDF) account selection policy', () => {
  it('picks earliest weekly reset strictly within the requested model pool', () => {
    const a = makeToken('acc-a', [geminiGroup(80, 24), claudeGroup(80, 120), argonGroup(80, 100)]);
    const b = makeToken('acc-b', [geminiGroup(80, 96), claudeGroup(80, 20), argonGroup(80, 30)]);

    expect(selectWith([a, b], 'gemini-4-hydrogen-medium')).toBe('acc-a');
    expect(selectWith([a, b], 'claude-opus-5-5-high')).toBe('acc-b');
    expect(selectWith([a, b], 'gemini-4-argon-medium')).toBe('acc-b');
  });

  it('proactively skips fresh 0% accounts (including 5h=0% when weekly>0) and falls back if all 0%', () => {
    const zero5h = makeToken('acc-zero5h', [geminiGroup(60, 18, 0, 2)]);
    const healthy = makeToken('acc-healthy', [geminiGroup(90, 96, 100, 5)]);
    expect(selectWith([zero5h, healthy], 'gemini-4-hydrogen-medium')).toBe('acc-healthy');

    // Past reset_time on 0% bucket means window already reset -> not treated as exhausted zero.
    const elapsedZero = makeToken('acc-elapsed', [geminiGroup(60, 18, 0, -0.5)]);
    expect(extractModelPoolQuotaInfo(elapsedZero, 'gemini-4-hydrogen-medium', NOW).isExhaustedZero).toBe(false);
    expect(selectWith([elapsedZero, healthy], 'gemini-4-hydrogen-medium')).toBe('acc-elapsed');

    // If all accounts report 0%, still returns a candidate (earliest weekly reset).
    const zeroA = makeToken('acc-z1', [geminiGroup(0, 20, 0, 2)]);
    const zeroB = makeToken('acc-z2', [geminiGroup(0, 80, 0, 2)]);
    expect(selectWith([zeroA, zeroB], 'gemini-4-hydrogen-medium')).toBe('acc-z1');
  });

  it('protects <10% tails when >12h remain, but burns them within <=12h of weekly reset', () => {
    const tailFar = makeToken('acc-tail-far', [geminiGroup(6, 30, 80, 4)]);
    const healthy = makeToken('acc-healthy', [geminiGroup(80, 96, 100, 5)]);
    expect(selectWith([tailFar, healthy], 'gemini-4-hydrogen-medium')).toBe('acc-healthy');

    const tailImminent = makeToken('acc-tail-soon', [geminiGroup(6, 10, 80, 4)]);
    expect(selectWith([tailImminent, healthy], 'gemini-4-hydrogen-medium')).toBe('acc-tail-soon');
  });

  it('allows up to 2 active sessions on the #1 account, then overflows the 3rd to #2', () => {
    const a = makeToken('acc-a', [geminiGroup(80, 20)]);
    const b = makeToken('acc-b', [geminiGroup(80, 72)]);

    expect(selectWith([a, b], 'gemini-4-hydrogen-medium', { workloads: { 'acc-a': 1, 'acc-b': 0 } })).toBe('acc-a');
    expect(selectWith([a, b], 'gemini-4-hydrogen-medium', { workloads: { 'acc-a': 2, 'acc-b': 0 } })).toBe('acc-b');
    // When every account is at or above cap (2), fallback still picks #1 by earliest reset.
    expect(selectWith([a, b], 'gemini-4-hydrogen-medium', { workloads: { 'acc-a': 2, 'acc-b': 2 } })).toBe('acc-a');
  });

  it('applies +36h penalty and 20% reserve to IDE account, but burns it when reset is much sooner or <=12h', () => {
    // Similar reset times: IDE account (+36h penalty) yields to peer.
    const ideSimilar = makeToken('acc-ide', [geminiGroup(90, 24)]);
    const peerSimilar = makeToken('acc-peer', [geminiGroup(90, 30)]);
    expect(selectWith([ideSimilar, peerSimilar], 'gemini-4-hydrogen-medium', { nativeClientAccountId: 'acc-ide' })).toBe('acc-peer');

    // IDE resets in 18h (effective 54h) while peer resets in 120h -> IDE burns to avoid wasting 90%.
    const ideSoon = makeToken('acc-ide', [geminiGroup(90, 18)]);
    const peerFar = makeToken('acc-peer', [geminiGroup(90, 120)]);
    expect(selectWith([ideSoon, peerFar], 'gemini-4-hydrogen-medium', { nativeClientAccountId: 'acc-ide' })).toBe('acc-ide');

    // Once IDE drops below 20% reserve while >12h left, peer takes over to protect phone/remote sessions.
    const ideReserved = makeToken('acc-ide', [geminiGroup(18, 18)]);
    expect(selectWith([ideReserved, peerFar], 'gemini-4-hydrogen-medium', { nativeClientAccountId: 'acc-ide' })).toBe('acc-peer');

    // Within final 12h before reset, IDE reserve relaxes so remaining 18% can be burned.
    const ideFinalHours = makeToken('acc-ide', [geminiGroup(18, 10)]);
    expect(selectWith([ideFinalHours, peerFar], 'gemini-4-hydrogen-medium', { nativeClientAccountId: 'acc-ide' })).toBe('acc-ide');
  });

  it('breaks ties within 6h weekly cohort by active 5h reset -> lower remaining % -> health score', () => {
    const started5h = makeToken('acc-started', [geminiGroup(70, 26, 55, 1.5)]);
    const untouched5h = makeToken('acc-untouched', [geminiGroup(30, 24, 100, 4.9)]);
    expect(selectWith([started5h, untouched5h], 'gemini-4-hydrogen-medium')).toBe('acc-started');

    // Both untouched 5h -> smaller remaining % wins within 6h cohort.
    const lowRem = makeToken('acc-low', [geminiGroup(25, 27, 100, 5)]);
    const highRem = makeToken('acc-high', [geminiGroup(85, 24, 100, 4.5)]);
    expect(selectWith([lowRem, highRem], 'gemini-4-hydrogen-medium')).toBe('acc-low');

    // Same remaining % and untouched 5h -> better health score wins.
    const healthy = makeToken('acc-ok', [geminiGroup(50, 26, 100, 5)]);
    const flaky = makeToken('acc-flaky', [geminiGroup(50, 24, 100, 5)]);
    expect(
      selectWith([healthy, flaky], 'gemini-4-hydrogen-medium', {
        healthScores: { 'acc-ok': 0.92, 'acc-flaky': 0.4 },
      }),
    ).toBe('acc-ok');
  });

  it('computes healthScore without quota bias and preserves sticky/preferred in AccountLeaseSelectionPolicy', async () => {
    const perf = new AccountPerformancePolicy({ now: () => NOW });
    perf.recordSuccess('fast', 'gemini-4-hydrogen-medium', 300);
    perf.recordFailure('slow', 'gemini-4-hydrogen-medium');
    expect(perf.healthScore({ accountId: 'fast', effectiveModel: 'gemini-4-hydrogen-medium' }))
      .toBeGreaterThan(perf.healthScore({ accountId: 'slow', effectiveModel: 'gemini-4-hydrogen-medium' }));

    const policy = new AccountLeaseSelectionPolicy();
    const a = makeToken('acc-a', [geminiGroup(80, 20)]);
    const b = makeToken('acc-b', [geminiGroup(80, 96)]);
    policy.bindSession('session:sticky-1', 'acc-b', NOW + HOUR);

    const pickedSticky = await policy.selectCandidate({
      allTokens: [['acc-a', a], ['acc-b', b]],
      sessionKey: 'session:sticky-1',
      model: 'gemini-4-hydrogen-medium',
      pickEarliestResetCandidate: (cands, getActive) => pickEarliestResetEntry({
        candidates: cands,
        now: NOW,
        model: 'gemini-4-hydrogen-medium',
        getTokenData: (id) => (id === 'acc-a' ? a : b),
        getEffectiveModelForAccount: () => 'gemini-4-hydrogen-medium',
        getWorkload: (id) => getActive(id),
        getHealthScore: () => 0.7,
      }),
      now: NOW,
      accountCooldowns: new Map(),
      rateLimitTracker: { isRateLimited: () => false, getRemainingWaitSeconds: () => 0 },
      config: {
        parityEnabled: true,
        parityShadowEnabled: false,
        schedulingMode: 'earliest-reset',
        maxWaitMs: 2000,
        noGoMismatchRateThreshold: 0.15,
        noGoErrorRateThreshold: 0.4,
      },
      logger: { warn: () => {}, error: () => {} },
    });
    expect(pickedSticky?.[0]).toBe('acc-b');
  });
});
