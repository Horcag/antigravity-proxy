import {
  isVerifiedSessionKey,
  type CacheHintEntry,
  type SessionBindingEntry,
  type SessionState,
} from './account-lease-selection-policy';

export interface ActiveSessionSnapshot {
  session_key: string;
  account_id: string;
  state: SessionState;
  last_activity_at: number;
  expires_at: number;
}

export function listActiveSessionBindings(
  sessionBindings: ReadonlyMap<string, SessionBindingEntry>,
  now = Date.now(),
): ActiveSessionSnapshot[] {
  const result: ActiveSessionSnapshot[] = [];
  for (const [sessionKey, binding] of sessionBindings.entries()) {
    if (binding.expiresAt <= now) continue;
    result.push({
      session_key: sessionKey,
      account_id: binding.accountId,
      state: binding.state,
      last_activity_at: binding.lastActivityAt,
      expires_at: binding.expiresAt,
    });
  }
  return result.sort((left, right) => right.last_activity_at - left.last_activity_at);
}

export function countActiveSessionBindingsByAccount(
  sessionBindings: ReadonlyMap<string, SessionBindingEntry>,
  now = Date.now(),
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const binding of sessionBindings.values()) {
    if (binding.expiresAt <= now) continue;
    counts.set(binding.accountId, (counts.get(binding.accountId) ?? 0) + 1);
  }
  return counts;
}

export function repinAllSessionBindings(
  sessionBindings: Map<string, SessionBindingEntry>,
  cacheHintBindings: Map<string, CacheHintEntry>,
  targetAccountId: string,
  tableIncarnation: number,
  expiresAt: number,
  now = Date.now(),
): number {
  let repinned = 0;
  for (const [sessionKey, binding] of sessionBindings.entries()) {
    if (binding.expiresAt <= now) {
      sessionBindings.delete(sessionKey);
      continue;
    }
    sessionBindings.set(sessionKey, {
      accountId: targetAccountId,
      generation: binding.generation + 1,
      tableIncarnation,
      state: 'active',
      migratingToAccountId: undefined,
      migrationOwnerRequestId: undefined,
      migrationExpiresAt: undefined,
      expiresAt: Math.max(binding.expiresAt, expiresAt),
      lastActivityAt: now,
    });
    repinned++;
  }
  cacheHintBindings.clear();
  return repinned;
}

export function repinSingleSessionBinding(
  sessionBindings: Map<string, SessionBindingEntry>,
  cacheHintBindings: Map<string, CacheHintEntry>,
  sessionKey: string,
  targetAccountId: string,
  tableIncarnation: number,
  expiresAt: number,
  now = Date.now(),
): boolean {
  const normalizedKey = sessionKey.trim();
  if (!isVerifiedSessionKey(normalizedKey) || !targetAccountId) {
    return false;
  }
  const current = sessionBindings.get(normalizedKey);
  sessionBindings.set(normalizedKey, {
    accountId: targetAccountId,
    generation: current ? current.generation + 1 : 1,
    tableIncarnation,
    state: 'active',
    migratingToAccountId: undefined,
    migrationOwnerRequestId: undefined,
    migrationExpiresAt: undefined,
    expiresAt: current ? Math.max(current.expiresAt, expiresAt) : expiresAt,
    lastActivityAt: now,
  });
  cacheHintBindings.delete(normalizedKey);
  return true;
}
