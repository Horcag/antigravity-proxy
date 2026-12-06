import { afterEach, describe, expect, it } from 'vitest';
import type { CloudAccount, CloudQuotaGroup } from '@/modules/cloud-account/types';
import { DEFAULT_PROXY_CONFIG } from '@/modules/config/types';
import { extractSessionKey } from '@/modules/proxy-gateway/server/cloudcode-request-adapter';
import { AccountLeaseService } from '@/modules/proxy-gateway/server/account-lease.service';
import { setServerConfig } from '@/server/server-config';

const HOUR = 3_600_000;

function makeAccount(id: string, weeklyResetHoursFromNow: number): CloudAccount {
  const now = Date.now();
  const quotaGroups: CloudQuotaGroup[] = [
    {
      display_name: 'Gemini Models',
      buckets: [
        { bucket_id: 'gemini-5h', window: '5h', remaining_fraction: 0.9, reset_time: new Date(now + 4 * HOUR).toISOString() },
        { bucket_id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.8, reset_time: new Date(now + weeklyResetHoursFromNow * HOUR).toISOString() },
      ],
    },
  ];
  return {
    id,
    provider: 'google',
    email: `${id}@example.com`,
    token: {
      access_token: `tok-${id}`,
      refresh_token: `ref-${id}`,
      expires_in: 3600,
      expiry_timestamp: Math.floor(now / 1000) + 3600,
      token_type: 'Bearer',
      project_id: 'shared-proj',
    },
    quota: {
      models: {
        'gemini-4-neon-high': { percentage: 80, remaining_fraction: 0.8, resetTime: new Date(now + weeklyResetHoursFromNow * HOUR).toISOString() },
      },
      quota_groups: quotaGroups,
      last_successful_refresh_at: now,
    },
    created_at: now - 10_000,
    last_used: now - 5_000,
    status: 'active',
  };
}

describe('root_cascade_id subagent session affinity', () => {
  afterEach(() => {
    setServerConfig(null);
  });

  it('maps parent chat and subagent with different sessionId/cascade_id to the exact same session key', () => {
    const rootUuid = '897670c2-1111-4444-8888-aaaaaaaaaaaa';
    const parentBody = {
      model: 'gemini-4-neon-high',
      request: {
        sessionId: '11111111111111111111',
        labels: {
          cascade_id: rootUuid,
          root_cascade_id: rootUuid,
        },
      },
    };
    const subagentBody = {
      model: 'gemini-4-neon-high',
      request: {
        sessionId: '99999999999999999999',
        labels: {
          cascade_id: '30cbd657-2222-4444-8888-bbbbbbbbbbbb',
          parent_cascade_id: rootUuid,
          root_cascade_id: rootUuid,
          subagent_type: 'DeepCoder',
        },
      },
    };

    const parentKey = extractSessionKey({ headers: {} }, parentBody);
    const subagentKey = extractSessionKey({ headers: {} }, subagentBody);
    expect(parentKey).toBe(`session:cascade:${rootUuid}`);
    expect(subagentKey).toBe(parentKey);

    // Explicit header still takes precedence if provided.
    expect(extractSessionKey({ headers: { 'x-ag-proxy-session-id': 'explicit-1' } }, subagentBody))
      .toBe('session:explicit-1');

    // Without labels, falls back to request.sessionId as before.
    expect(extractSessionKey({ headers: {} }, { request: { sessionId: 'legacy-sess' } }))
      .toBe('session:legacy-sess');
  });

  it('keeps parent and subagent on the same account and migrates both together on 429', async () => {
    setServerConfig({
      ...DEFAULT_PROXY_CONFIG,
      scheduling_mode: 'earliest-reset',
      parity_enabled: true,
      max_wait_seconds: 0,
    });
    const accounts = [makeAccount('acc-a', 20), makeAccount('acc-b', 72)];
    const service = new AccountLeaseService(
      {
        getAccounts: async () => accounts,
        updateTokenIfCurrent: () => true,
        updateQuotaIfCurrent: () => true,
        updateLastUsedIfCurrent: () => true,
        suspendAccountIfCurrent: () => true,
      } as any,
      {
        refreshAccessToken: async () => { throw new Error('unexpected refresh'); },
        fetchProjectId: async () => 'shared-proj',
        fetchQuota: async () => accounts[0].quota!,
      } as any,
    );
    await service.loadAccounts();

    const rootUuid = '77777777-1111-4444-8888-cccccccccccc';
    const parentKey = extractSessionKey(
      { headers: {} },
      { request: { sessionId: '100', labels: { cascade_id: rootUuid, root_cascade_id: rootUuid } } },
    )!;
    const subagentKey = extractSessionKey(
      { headers: {} },
      { request: { sessionId: '200', labels: { cascade_id: 'sub-1', parent_cascade_id: rootUuid, root_cascade_id: rootUuid } } },
    )!;
    expect(subagentKey).toBe(parentKey);

    // 1. Parent starts -> binds earliest-reset acc-a.
    const parentLease1 = await service.acquireAttemptLease({
      sessionKey: parentKey,
      model: 'gemini-4-neon-high',
      deferSessionBinding: true,
      requestId: 'req-parent-1',
    });
    expect(parentLease1?.account.id).toBe('acc-a');
    service.confirmOrBindSession(parentKey, 'acc-a', parentLease1!.generation, 'req-parent-1', undefined, parentLease1!.tableIncarnation);
    parentLease1!.completeAffinityPlacement?.('committed');
    parentLease1!.releaseReservation();

    // 2. Subagent starts -> lands on same acc-a as parent.
    const subLease1 = await service.acquireAttemptLease({
      sessionKey: subagentKey,
      model: 'gemini-4-neon-high',
      deferSessionBinding: true,
      requestId: 'req-sub-1',
    });
    expect(subLease1?.account.id).toBe('acc-a');
    subLease1!.releaseReservation();

    // 3. acc-a hits 429 QuotaExhausted -> subagent migrates shared session to acc-b.
    await service.markFromUpstreamError({
      accountIdOrEmail: 'acc-a',
      status: 429,
      retryAfter: '3600',
      model: 'gemini-4-neon-high',
      body: 'QUOTA_EXHAUSTED',
    });
    const migAuth = service.authorizeBoundSessionMigration(subagentKey, 'gemini-4-neon-high', 'req-sub-mig');
    expect(migAuth).toBeDefined();

    const subLease2 = await service.acquireAttemptLease({
      sessionKey: subagentKey,
      model: 'gemini-4-neon-high',
      excludeAccountIds: ['acc-a'],
      deferSessionBinding: true,
      migrationAuthorization: migAuth,
      requestId: 'req-sub-mig',
    });
    expect(subLease2?.account.id).toBe('acc-b');
    const cap = service.startSessionMigration(
      subagentKey,
      subLease2!.generation,
      'acc-b',
      'req-sub-mig',
      subLease2!.tableIncarnation,
    );
    expect(cap).not.toBeNull();
    service.confirmOrBindSession(subagentKey, 'acc-b', cap!.generation, 'req-sub-mig', undefined, cap!.tableIncarnation);
    subLease2!.completeAffinityPlacement?.('committed');
    subLease2!.releaseReservation();

    // 4. Parent's next turn automatically routes to acc-b along with subagent!
    const parentLease2 = await service.acquireAttemptLease({
      sessionKey: parentKey,
      model: 'gemini-4-neon-high',
      deferSessionBinding: true,
      requestId: 'req-parent-2',
    });
    expect(parentLease2?.account.id).toBe('acc-b');
    parentLease2!.releaseReservation();
  });
});
