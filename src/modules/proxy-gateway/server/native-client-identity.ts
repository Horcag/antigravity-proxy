import crypto from 'node:crypto';
import type { AccountLeaseTokenData } from './account-lease-token-types';
import { extractBearerToken, findAccountIdByAccessToken } from './passive-native-quota';
import { fetchWithGoTransport } from './go-upstream-transport';

export type NativeClientIdentitySource =
  | 'token_match'
  | 'project_match'
  | 'native_userinfo'
  | 'oauth_userinfo';

export interface NativeClientIdentitySnapshot {
  accountId: string | null;
  email: string | null;
  detectedAt: number;
  source: NativeClientIdentitySource;
}

export interface NativeClientIdentityTrackerOptions {
  now?: () => number;
  identityTtlMs?: number;
  tokenCacheTtlMs?: number;
  fetchUserInfoEmail?: (accessToken: string) => Promise<string | null>;
}

interface CachedTokenIdentity {
  email: string | null;
  expiresAt: number;
}

const DEFAULT_IDENTITY_TTL_MS = 24 * 3_600_000;
const DEFAULT_TOKEN_CACHE_TTL_MS = 60 * 60_000;
const FAILED_LOOKUP_TTL_MS = 5 * 60_000;
const MAX_TOKEN_CACHE_ENTRIES = 64;
const IGNORED_FALLBACK_PROJECTS = new Set(['silver-orbit-5m7qc']);

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function normalizeEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return trimmed.includes('@') ? trimmed : null;
}

function findAccountIdByEmail(
  tokens: ReadonlyMap<string, AccountLeaseTokenData>,
  email: string,
): string | null {
  const target = email.trim().toLowerCase();
  for (const [accountId, tokenData] of tokens.entries()) {
    if (tokenData.email?.trim().toLowerCase() === target) {
      return accountId;
    }
  }
  return null;
}

function findUniqueAccountByProjectId(
  tokens: ReadonlyMap<string, AccountLeaseTokenData>,
  rawProjectId: unknown,
): { accountId: string; email: string } | null {
  if (typeof rawProjectId !== 'string') return null;
  const projectId = rawProjectId.trim();
  if (!projectId || IGNORED_FALLBACK_PROJECTS.has(projectId)) return null;

  let match: { accountId: string; email: string } | null = null;
  for (const [accountId, tokenData] of tokens.entries()) {
    if (tokenData.project_id?.trim() === projectId) {
      if (match) return null; // Ambiguous project_id shared by multiple accounts.
      match = { accountId, email: tokenData.email };
    }
  }
  return match;
}

async function defaultFetchUserInfoEmail(accessToken: string): Promise<string | null> {
  if (process.env.NODE_ENV === 'test' || process.env.VITEST === 'true') {
    return null;
  }
  const response = await fetchWithGoTransport('https://www.googleapis.com/oauth2/v2/userinfo', {
    method: 'GET',
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(8_000),
    transportKey: 'client:passthrough',
  });
  if (!response.ok) return null;
  const data = (await response.json()) as { email?: unknown };
  return normalizeEmail(data?.email);
}

export class NativeClientIdentityTracker {
  private readonly now: () => number;
  private readonly identityTtlMs: number;
  private readonly tokenCacheTtlMs: number;
  private readonly fetchUserInfoEmail: (accessToken: string) => Promise<string | null>;
  private readonly tokenCache = new Map<string, CachedTokenIdentity>();
  private readonly inFlightLookups = new Map<string, Promise<void>>();
  private current: NativeClientIdentitySnapshot | null = null;
  private latestObservedTokenHash: string | null = null;

  constructor(options: NativeClientIdentityTrackerOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.identityTtlMs = options.identityTtlMs ?? DEFAULT_IDENTITY_TTL_MS;
    this.tokenCacheTtlMs = options.tokenCacheTtlMs ?? DEFAULT_TOKEN_CACHE_TTL_MS;
    this.fetchUserInfoEmail = options.fetchUserInfoEmail ?? defaultFetchUserInfoEmail;
  }

  getSnapshot(): NativeClientIdentitySnapshot | null {
    if (!this.current) return null;
    if (this.now() - this.current.detectedAt > this.identityTtlMs) {
      this.current = null;
      return null;
    }
    return { ...this.current };
  }

  getActiveAccountId(): string | null {
    return this.getSnapshot()?.accountId ?? null;
  }

  reconcileWithTokens(tokens: ReadonlyMap<string, AccountLeaseTokenData>): void {
    const snap = this.getSnapshot();
    if (!snap) return;
    if (snap.email) {
      const matchedId = findAccountIdByEmail(tokens, snap.email);
      if (matchedId !== snap.accountId) {
        this.current = { ...snap, accountId: matchedId };
      }
      return;
    }
    if (snap.accountId && !tokens.has(snap.accountId)) {
      this.current = { ...snap, accountId: null };
    }
  }

  observeNativeRequest(params: {
    authorizationHeader?: string | string[];
    projectId?: unknown;
    getTokens: () => ReadonlyMap<string, AccountLeaseTokenData>;
  }): void {
    const tokens = params.getTokens();
    const now = this.now();
    const accessToken = extractBearerToken(params.authorizationHeader);
    const tokenHash = accessToken ? hashToken(accessToken) : null;
    if (tokenHash) {
      this.latestObservedTokenHash = tokenHash;
    }

    // 1. Fast exact token match in pool cache.
    if (accessToken && tokenHash) {
      const matchedId = findAccountIdByAccessToken(
        tokens as Map<string, AccountLeaseTokenData>,
        accessToken,
      );
      if (matchedId) {
        const email = normalizeEmail(tokens.get(matchedId)?.email);
        this.setTokenCache(tokenHash, email, now + this.tokenCacheTtlMs);
        this.current = { accountId: matchedId, email, detectedAt: now, source: 'token_match' };
        return;
      }

      // 2. Cached resolution by token hash.
      const cached = this.tokenCache.get(tokenHash);
      if (cached && cached.expiresAt > now) {
        if (cached.email) {
          this.current = {
            accountId: findAccountIdByEmail(tokens, cached.email),
            email: cached.email,
            detectedAt: now,
            source: this.current?.email === cached.email ? this.current.source : 'oauth_userinfo',
          };
          return;
        }
      }
    }

    // 3. Unique project_id match from native request payload.
    const projectMatch = findUniqueAccountByProjectId(tokens, params.projectId);
    if (projectMatch) {
      const email = normalizeEmail(projectMatch.email);
      if (tokenHash && email) {
        this.setTokenCache(tokenHash, email, now + this.tokenCacheTtlMs);
      }
      this.current = {
        accountId: projectMatch.accountId,
        email,
        detectedAt: now,
        source: 'project_match',
      };
      return;
    }

    // 4. Non-blocking background userinfo lookup (deduplicated per token hash).
    if (accessToken && tokenHash && !this.inFlightLookups.has(tokenHash)) {
      const cached = this.tokenCache.get(tokenHash);
      if (cached && cached.expiresAt > now) return;
      const lookup = this.resolveEmailInBackground(accessToken, tokenHash, params.getTokens);
      this.inFlightLookups.set(tokenHash, lookup);
      void lookup.finally(() => {
        if (this.inFlightLookups.get(tokenHash) === lookup) {
          this.inFlightLookups.delete(tokenHash);
        }
      });
    }
  }

  observeNativeUserInfo(params: {
    email?: unknown;
    authorizationHeader?: string | string[];
    tokens: ReadonlyMap<string, AccountLeaseTokenData>;
  }): void {
    const email = normalizeEmail(params.email);
    if (!email) return;
    const now = this.now();
    const accessToken = extractBearerToken(params.authorizationHeader);
    if (accessToken) {
      const tokenHash = hashToken(accessToken);
      this.latestObservedTokenHash = tokenHash;
      this.setTokenCache(tokenHash, email, now + this.tokenCacheTtlMs);
    }
    this.current = {
      accountId: findAccountIdByEmail(params.tokens, email),
      email,
      detectedAt: now,
      source: 'native_userinfo',
    };
  }

  private async resolveEmailInBackground(
    accessToken: string,
    tokenHash: string,
    getTokens: () => ReadonlyMap<string, AccountLeaseTokenData>,
  ): Promise<void> {
    try {
      const email = await this.fetchUserInfoEmail(accessToken);
      const now = this.now();
      if (!email) {
        this.setTokenCache(tokenHash, null, now + FAILED_LOOKUP_TTL_MS);
        return;
      }
      this.setTokenCache(tokenHash, email, now + this.tokenCacheTtlMs);
      // Ignore stale background lookup if the client has already switched to a newer token.
      if (this.latestObservedTokenHash && this.latestObservedTokenHash !== tokenHash) {
        return;
      }
      this.current = {
        accountId: findAccountIdByEmail(getTokens(), email),
        email,
        detectedAt: now,
        source: 'oauth_userinfo',
      };
    } catch {
      this.setTokenCache(tokenHash, null, this.now() + FAILED_LOOKUP_TTL_MS);
    }
  }

  private setTokenCache(tokenHash: string, email: string | null, expiresAt: number): void {
    if (this.tokenCache.size >= MAX_TOKEN_CACHE_ENTRIES && !this.tokenCache.has(tokenHash)) {
      const oldest = this.tokenCache.keys().next().value;
      if (oldest) this.tokenCache.delete(oldest);
    }
    this.tokenCache.set(tokenHash, { email, expiresAt });
  }
}
