import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';

const dataUrl = (code) => `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
const code = ts.transpileModule(fs.readFileSync(new URL('./quotaSummary.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.ESNext },
}).outputText;
const {
  summarizeAccountQuota,
  listDisplayQuotaModels,
  formatRemainingDuration,
  compareAccountsByWeeklyReset,
} = await import(dataUrl(code));

const NOW_MS = Date.parse('2026-11-18T04:13:20Z');

test('formatRemainingDuration renders days, hours, minutes, and reset states cleanly', () => {
  assert.equal(formatRemainingDuration('2026-11-20T09:13:20Z', NOW_MS), '2д 5ч');
  assert.equal(formatRemainingDuration('2026-11-21T04:13:20Z', NOW_MS), '3д');
  assert.equal(formatRemainingDuration('2026-11-18T18:33:20Z', NOW_MS), '14ч 20м');
  assert.equal(formatRemainingDuration('2026-11-18T09:13:20Z', NOW_MS), '5ч');
  assert.equal(formatRemainingDuration('2026-11-18T04:58:20Z', NOW_MS), '45м');
  assert.equal(formatRemainingDuration('2026-11-18T04:13:50Z', NOW_MS), '<1м');
  assert.equal(formatRemainingDuration('2026-11-18T04:13:20Z', NOW_MS), 'сброс');
  assert.equal(formatRemainingDuration('2026-11-17T00:00:00Z', NOW_MS), 'сброс');
  assert.equal(formatRemainingDuration('', NOW_MS), null);
  assert.equal(formatRemainingDuration(null, NOW_MS), null);
});

test('summarizeAccountQuota formats 5h and weekly group quotas with remaining time for Pro account', () => {
  const quota = {
    subscription_tier: 'g1-pro-tier',
    models: {
      'gemini-4-argon-high': { percentage: 70, resetTime: '2026-11-23T16:40:10Z', display_name: 'Gemini 4 Argon (High)' },
      'gemini-4-argon-medium': { percentage: 70, resetTime: '2026-11-23T16:40:10Z', display_name: 'Gemini 4 Argon (Medium)' },
      'gemini-4-hydrogen-medium': { percentage: 94, resetTime: '2026-11-18T08:40:53Z', display_name: 'Gemini 4 Hydrogen (Medium)' },
      'gemini-4-hydrogen-sonar': { percentage: 94, resetTime: '2026-11-18T08:40:53Z' },
      'gemini-2.5-flash': { percentage: 100, resetTime: '2026-11-18T12:00:00Z' },
      'claude-opus-5-5-high': { percentage: 100, resetTime: '2026-11-18T12:00:00Z', display_name: 'Claude Opus 5.5 (High)' },
    },
    quota_groups: [
      {
        display_name: 'Gemini Models',
        description: 'Models within this group: Gemini 4 Hydrogen, Gemini 3.8 Flash',
        buckets: [
          { bucket_id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.985, reset_time: '2026-11-20T05:13:20Z' },
          { bucket_id: 'gemini-5h', window: '5h', remaining_fraction: 0.946, reset_time: '2026-11-18T08:40:53Z' },
        ],
      },
      {
        display_name: 'Claude and GPT models',
        description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5, GPT-OSS 120B',
        buckets: [
          { bucket_id: '3p-weekly', window: 'weekly', remaining_fraction: 1, reset_time: '2026-11-25T04:15:36Z' },
          { bucket_id: '3p-5h', window: '5h', remaining_fraction: 1, reset_time: '2026-11-18T09:15:36Z' },
        ],
      },
      {
        display_name: 'Gemini 4 Argon',
        description: 'For paid Pro plans, Argon quota is separate.',
        buckets: [
          { bucket_id: 'gemini-argon-wtu-weekly', window: 'weekly', remaining_fraction: 0.703, reset_time: '2026-11-23T16:40:10Z' },
        ],
      },
    ],
  };

  const summary = summarizeAccountQuota(quota, NOW_MS);
  assert.equal(summary.tierLabel, 'g1-pro-tier · Hydrogen');
  assert.equal(summary.hasArgon, false);
  assert.equal(summary.hasHydrogen, true);
  assert.deepEqual(
    summary.groups.map((g) => g.compactText),
    [
      'Gemini (Hydrogen / 3.8): 5ч 94% · Нед 98% (2д 1ч)',
      'Claude / GPT: 5ч 100% · Нед 100% (7д)',
    ],
  );
  assert.deepEqual(summary.soonestWeeklyReset, {
    groupId: 'gemini',
    groupLabel: 'Gemini (Hydrogen / 3.8)',
    percentage: 98,
    resetTime: '2026-11-20T05:13:20Z',
    resetMs: Date.parse('2026-11-20T05:13:20Z'),
    remainingMs: Date.parse('2026-11-20T05:13:20Z') - NOW_MS,
    remainingText: '2д 1ч',
  });

  const modelIds = listDisplayQuotaModels(quota).map((m) => m.modelId);
  assert.deepEqual(modelIds, [
    'gemini-4-argon-high',
    'gemini-4-argon-medium',
    'gemini-4-hydrogen-medium',
    'claude-opus-5-5-high',
  ]);
});

test('summarizeAccountQuota omits Argon row on standard accounts without Argon access', () => {
  const quota = {
    subscription_tier: 'Standard',
    models: {
      'gemini-3.8-flash-high': { percentage: 100, resetTime: '2026-11-18T09:16:07Z', display_name: 'Gemini 3.8 Flash (High)' },
      'gemini-4-hydrogen-sonar': { percentage: 100, resetTime: '2026-11-18T09:16:07Z' },
      'gemini-2.5-flash-thinking': { percentage: 100, resetTime: '2026-11-18T09:16:07Z' },
    },
    quota_groups: [
      {
        display_name: 'Gemini Models',
        description: 'Models within this group: Gemini 4 Neon, Gemini 4 Argon, Gemini 3.8 Flash',
        buckets: [
          { bucket_id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.65, reset_time: '2026-11-21T07:53:27Z' },
          { bucket_id: 'gemini-5h', window: '5h', remaining_fraction: 1, reset_time: '2026-11-18T09:16:07Z' },
        ],
      },
    ],
  };

  const summary = summarizeAccountQuota(quota, NOW_MS);
  assert.equal(summary.tierLabel, 'Standard');
  assert.equal(summary.hasArgon, false);
  assert.equal(summary.hasHydrogen, false);
  assert.deepEqual(summary.groups.map((g) => g.compactText), ['Gemini (3.8 Flash): 5ч 100% · Нед 65% (3д 3ч)']);
});

test('summarizeAccountQuota highlights Neon and Hydrogen while omitting removed Argon buckets', () => {
  const quota = {
    subscription_tier: 'Google AI Pro',
    models: {
      'gemini-4-neon-high': { percentage: 100, resetTime: '2026-11-19T07:01:01Z', display_name: 'Gemini 4 Neon (High)' },
      'gemini-4-argon-medium': { percentage: 80, resetTime: '2026-11-26T02:01:01Z', display_name: 'Gemini 4 Argon (Medium)' },
      'gemini-4-hydrogen-medium': { percentage: 95, resetTime: '2026-11-19T07:01:01Z', display_name: 'Gemini 4 Hydrogen (Medium)' },
    },
    quota_groups: [
      {
        display_name: 'Gemini Models',
        buckets: [
          { bucket_id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.99, reset_time: '2026-11-26T02:01:01Z' },
          { bucket_id: 'gemini-5h', window: '5h', remaining_fraction: 0.95, reset_time: '2026-11-19T07:01:01Z' },
        ],
      },
      {
        display_name: 'Gemini 4 Argon',
        buckets: [
          { bucket_id: 'gemini-argon-wtu-weekly', window: 'weekly', remaining_fraction: 0.80, reset_time: '2026-11-26T02:01:01Z' },
        ],
      },
    ],
  };

  const summary = summarizeAccountQuota(quota, NOW_MS);
  assert.equal(summary.hasNeon, true);
  assert.equal(summary.hasArgon, false);
  assert.equal(summary.tierLabel, 'Google AI Pro · Neon + Hydrogen');
  assert.deepEqual(summary.groups.map((g) => g.id), ['gemini']);
  assert.equal(summary.groups[0].compactText, 'Gemini (Neon / Hydrogen / 3.8): 5ч 95% · Нед 99% (7д 21ч)');
  assert.equal(listDisplayQuotaModels(quota)[0].modelId, 'gemini-4-neon-high');
});

test('compareAccountsByWeeklyReset prioritizes active accounts with remaining weekly quota ending soonest', () => {
  const makeAcc = (id, disabled, fraction, resetTime) => ({
    id,
    email: `${id}@example.test`,
    disabled,
    quota: resetTime
      ? {
          models: {},
          quota_groups: [
            {
              display_name: 'Gemini Models',
              buckets: [
                { bucket_id: 'gemini-weekly', window: 'weekly', remaining_fraction: fraction, reset_time: resetTime },
              ],
            },
          ],
        }
      : undefined,
  });

  const accounts = [
    makeAcc('later', false, 0.9, '2026-11-23T04:13:20Z'),
    makeAcc('disabled-soon', true, 0.8, '2026-11-18T06:00:00Z'),
    makeAcc('empty-soon', false, 0, '2026-11-18T08:00:00Z'),
    makeAcc('no-quota', false, 0, null),
    makeAcc('burn-first', false, 0.45, '2026-11-18T18:13:20Z'),
  ];

  accounts.sort((a, b) => compareAccountsByWeeklyReset(a, b, NOW_MS));
  assert.deepEqual(
    accounts.map((a) => a.id),
    ['burn-first', 'later', 'empty-soon', 'no-quota', 'disabled-soon'],
  );
});
