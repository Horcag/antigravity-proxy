import { describe, expect, it, vi } from 'vitest';
import { NativeClientIdentityTracker } from '@/modules/proxy-gateway/server/native-client-identity';
import type { AccountLeaseTokenData } from '@/modules/proxy-gateway/server/account-lease-token-types';

function makeToken(
  id: string,
  email: string,
  accessToken: string,
  projectId?: string,
): AccountLeaseTokenData {
  return {
    account_id: id,
    email,
    access_token: accessToken,
    refresh_token: `ref-${id}`,
    token_type: 'Bearer',
    expires_in: 3600,
    expiry_timestamp: 9999999999,
    project_id: projectId,
    model_quotas: {},
    model_limits: {},
    model_reset_times: {},
    model_forwarding_rules: {},
  };
}

describe('NativeClientIdentityTracker', () => {
  it('matches immediately by exact access token without calling userinfo', () => {
    const fetchUserInfoEmail = vi.fn(async () => 'should-not-be-called@example.com');
    const tracker = new NativeClientIdentityTracker({ fetchUserInfoEmail, now: () => 1_000_000 });
    const tokens = new Map([
      ['acc-1', makeToken('acc-1', 'lozzagara78@gmail.com', 'ya29.exact-1', 'proj-1')],
      ['acc-2', makeToken('acc-2', 'other@gmail.com', 'ya29.exact-2', 'proj-2')],
    ]);

    tracker.observeNativeRequest({
      authorizationHeader: 'Bearer ya29.exact-1',
      getTokens: () => tokens,
    });

    expect(tracker.getSnapshot()).toEqual({
      accountId: 'acc-1',
      email: 'lozzagara78@gmail.com',
      detectedAt: 1_000_000,
      source: 'token_match',
    });
    expect(fetchUserInfoEmail).not.toHaveBeenCalled();
  });

  it('matches by unique project_id while ignoring fallback and ambiguous projects', () => {
    const fetchUserInfoEmail = vi.fn(async () => null);
    const tracker = new NativeClientIdentityTracker({ fetchUserInfoEmail, now: () => 2_000_000 });
    const tokens = new Map([
      ['acc-1', makeToken('acc-1', 'one@gmail.com', 'tok-1', 'unique-proj-1')],
      ['acc-2', makeToken('acc-2', 'two@gmail.com', 'tok-2', 'shared-proj')],
      ['acc-3', makeToken('acc-3', 'three@gmail.com', 'tok-3', 'shared-proj')],
    ]);

    tracker.observeNativeRequest({
      authorizationHeader: 'Bearer ya29.ide-separate-token',
      projectId: 'unique-proj-1',
      getTokens: () => tokens,
    });
    expect(tracker.getActiveAccountId()).toBe('acc-1');
    expect(tracker.getSnapshot()?.source).toBe('project_match');

    // Ambiguous project_id should not overwrite with wrong match.
    const tracker2 = new NativeClientIdentityTracker({ fetchUserInfoEmail, now: () => 2_000_000 });
    tracker2.observeNativeRequest({ projectId: 'shared-proj', getTokens: () => tokens });
    tracker2.observeNativeRequest({ projectId: 'silver-orbit-5m7qc', getTokens: () => tokens });
    expect(tracker2.getSnapshot()).toBeNull();
  });

  it('resolves unseen IDE Bearer token via deduplicated background userinfo and switches automatically on relogin', async () => {
    const fetchUserInfoEmail = vi.fn(async (token: string) => {
      if (token === 'ya29.ide-first') return 'lozzagara78@gmail.com';
      if (token === 'ya29.ide-second') return 'backup@gmail.com';
      return null;
    });
    let currentNow = 3_000_000;
    const tracker = new NativeClientIdentityTracker({
      fetchUserInfoEmail,
      now: () => currentNow,
    });
    const tokens = new Map([
      ['acc-1', makeToken('acc-1', 'lozzagara78@gmail.com', 'proxy-tok-1')],
      ['acc-2', makeToken('acc-2', 'backup@gmail.com', 'proxy-tok-2')],
    ]);

    // Multiple rapid requests with same unseen token trigger only 1 lookup.
    tracker.observeNativeRequest({ authorizationHeader: 'Bearer ya29.ide-first', getTokens: () => tokens });
    tracker.observeNativeRequest({ authorizationHeader: 'Bearer ya29.ide-first', getTokens: () => tokens });
    await vi.waitFor(() => expect(tracker.getActiveAccountId()).toBe('acc-1'));
    expect(fetchUserInfoEmail).toHaveBeenCalledTimes(1);

    // User switches IDE account -> new token resolves and flips active IDE account.
    currentNow += 5_000;
    tracker.observeNativeRequest({ authorizationHeader: 'Bearer ya29.ide-second', getTokens: () => tokens });
    await vi.waitFor(() => expect(tracker.getActiveAccountId()).toBe('acc-2'));
    expect(tracker.getSnapshot()?.email).toBe('backup@gmail.com');
    expect(fetchUserInfoEmail).toHaveBeenCalledTimes(2);
  });

  it('handles external account not in pool and reconciles when account is added or removed', async () => {
    const tracker = new NativeClientIdentityTracker({
      fetchUserInfoEmail: async () => 'external@gmail.com',
      now: () => 4_000_000,
    });
    const tokens = new Map([
      ['acc-1', makeToken('acc-1', 'other@gmail.com', 'tok-1')],
    ]);

    tracker.observeNativeRequest({ authorizationHeader: 'Bearer ya29.ext', getTokens: () => tokens });
    await vi.waitFor(() => expect(tracker.getSnapshot()?.email).toBe('external@gmail.com'));
    expect(tracker.getActiveAccountId()).toBeNull();

    // Account added to pool later -> reconcile links accountId automatically.
    tokens.set('acc-ext', makeToken('acc-ext', 'external@gmail.com', 'tok-ext'));
    tracker.reconcileWithTokens(tokens);
    expect(tracker.getActiveAccountId()).toBe('acc-ext');

    // Account removed from pool -> accountId clears cleanly while preserving email.
    tokens.delete('acc-ext');
    tracker.reconcileWithTokens(tokens);
    expect(tracker.getActiveAccountId()).toBeNull();
    expect(tracker.getSnapshot()?.email).toBe('external@gmail.com');
  });

  it('ignores stale background lookup if client already moved to a newer token', async () => {
    let resolveOld!: (value: string | null) => void;
    const fetchUserInfoEmail = vi.fn((token: string) => {
      if (token === 'ya29.old') {
        return new Promise<string | null>((resolve) => {
          resolveOld = resolve;
        });
      }
      return Promise.resolve('new@gmail.com');
    });
    const tracker = new NativeClientIdentityTracker({ fetchUserInfoEmail, now: () => 5_000_000 });
    const tokens = new Map([
      ['acc-old', makeToken('acc-old', 'old@gmail.com', 'p-old')],
      ['acc-new', makeToken('acc-new', 'new@gmail.com', 'p-new')],
    ]);

    tracker.observeNativeRequest({ authorizationHeader: 'Bearer ya29.old', getTokens: () => tokens });
    tracker.observeNativeRequest({ authorizationHeader: 'Bearer ya29.new', getTokens: () => tokens });
    await vi.waitFor(() => expect(tracker.getActiveAccountId()).toBe('acc-new'));

    resolveOld('old@gmail.com');
    await Promise.resolve();
    expect(tracker.getActiveAccountId()).toBe('acc-new');
  });
});
