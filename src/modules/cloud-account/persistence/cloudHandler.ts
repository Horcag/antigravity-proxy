import { accountAccessCheckIdentity, type AccountAccessCheck } from '../access-check';
import { needsAccountReview } from '../account-review';
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { CloudAccount, CloudAccountSchema, CloudQuotaData } from '@/modules/cloud-account/types';
import { decryptJson, encryptJson } from '@/shared/security/encryption';
import { getDatabasePath } from '@/shared/paths';

interface AccountRow {
  id: string;
  provider: CloudAccount['provider'];
  email: string;
  name: string | null;
  avatar_url: string | null;
  token_json: string;
  quota_json: string | null;
  created_at: number;
  last_used: number;
  status: CloudAccount['status'] | null;
  status_reason: string | null;
  is_active: number;
  proxy_url: string | null;
}

export class CloudAccountRepo {
  private static database: Database.Database | null = null;

  static init(): void {
    this.getDatabase();
  }

  static close(): void {
    this.database?.close();
    this.database = null;
  }

  private static getDatabase(): Database.Database {
    if (this.database) {
      return this.database;
    }
    const database = new Database(getDatabasePath());
    database.pragma('journal_mode = WAL');
    database.pragma('busy_timeout = 3000');
    database.exec(`
      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        email TEXT NOT NULL COLLATE NOCASE UNIQUE,
        name TEXT,
        avatar_url TEXT,
        token_json TEXT NOT NULL,
        quota_json TEXT,
        created_at INTEGER NOT NULL,
        last_used INTEGER NOT NULL,
        status TEXT DEFAULT 'active',
        status_reason TEXT,
        is_active INTEGER DEFAULT 0,
        proxy_url TEXT
      );
    `);
    database.exec(`CREATE TABLE IF NOT EXISTS account_access_checks (
      account_id TEXT PRIMARY KEY, result_json TEXT NOT NULL
    )`);
    database.exec(`CREATE TABLE IF NOT EXISTS native_session_pins (
      session_hash TEXT PRIMARY KEY, account_id TEXT NOT NULL, identity_hash TEXT NOT NULL
    )`);
    this.database = database;
    return database;
  }

  private static toAccount(row: AccountRow): CloudAccount {
    return CloudAccountSchema.parse({
      id: row.id,
      provider: row.provider,
      email: row.email,
      name: row.name,
      avatar_url: row.avatar_url,
      token: decryptJson(row.token_json),
      quota: row.quota_json ? decryptJson(row.quota_json) : undefined,
      created_at: row.created_at,
      last_used: row.last_used,
      status: row.status ?? 'active',
      status_reason: row.status_reason ?? undefined,
      is_active: Boolean(row.is_active),
      proxy_url: row.proxy_url ?? undefined,
    });
  }

  static nativeSessionAccount(sessionKey: string): string | undefined {
    const hash = createHash('sha256').update(sessionKey).digest('hex');
    return this.getDatabase().prepare('SELECT account_id FROM native_session_pins WHERE session_hash = ?')
      .pluck().get(hash) as string | undefined;
  }

  private static nativeSessionIdentityHash(account: CloudAccount): string | null {
    if (!account.id || !account.email?.trim() || !account.provider) return null;
    return createHash('sha256')
      .update(JSON.stringify([account.provider, account.email.trim().toLowerCase()]))
      .digest('hex');
  }

  /** Commit ownership before any conversation data can be sent, including a failed first attempt. */
  static claimNativeSession(sessionKey: string, account: CloudAccount): boolean {
    const identity = this.nativeSessionIdentityHash(account);
    if (!identity || !account.token?.access_token) return false;
    const hash = createHash('sha256').update(sessionKey).digest('hex');
    const db = this.getDatabase();
    return db.transaction(() => {
      db.prepare('INSERT INTO native_session_pins VALUES (?, ?, ?) ON CONFLICT(session_hash) DO NOTHING')
        .run(hash, account.id, identity);
      return !!db.prepare('SELECT 1 FROM native_session_pins WHERE session_hash = ? AND account_id = ? AND identity_hash = ?')
        .get(hash, account.id, identity);
    }).immediate();
  }

  static countNativeSessionPinsByAccount(): Map<string, number> {
    const rows = this.getDatabase()
      .prepare('SELECT account_id, COUNT(*) AS count FROM native_session_pins GROUP BY account_id')
      .all() as Array<{ account_id: string; count: number }>;
    const counts = new Map<string, number>();
    for (const row of rows) {
      counts.set(row.account_id, Number(row.count) || 0);
    }
    return counts;
  }

  static repinNativeSessions(account: CloudAccount): number {
    const identity = this.nativeSessionIdentityHash(account);
    if (!identity) return 0;
    const db = this.getDatabase();
    return db.transaction(() => {
      const result = db
        .prepare('UPDATE native_session_pins SET account_id = ?, identity_hash = ? WHERE account_id != ? OR identity_hash != ?')
        .run(account.id, identity, account.id, identity);
      return result.changes;
    }).immediate();
  }

  static repinNativeSession(sessionKey: string, account: CloudAccount): boolean {
    const identity = this.nativeSessionIdentityHash(account);
    if (!identity || !sessionKey.trim()) return false;
    const hash = createHash('sha256').update(sessionKey.trim()).digest('hex');
    const db = this.getDatabase();
    return db.transaction(() => {
      db.prepare(
        'INSERT INTO native_session_pins (session_hash, account_id, identity_hash) VALUES (?, ?, ?) ON CONFLICT(session_hash) DO UPDATE SET account_id = excluded.account_id, identity_hash = excluded.identity_hash',
      ).run(hash, account.id, identity);
      return true;
    }).immediate();
  }

  static async getAccounts(): Promise<CloudAccount[]> {
    const rows = this.getDatabase()
      .prepare('SELECT * FROM accounts ORDER BY last_used DESC')
      .all() as AccountRow[];
    return rows.map((row) => this.toAccount(row));
  }

  static async getAccount(accountId: string): Promise<CloudAccount | undefined> {
    const row = this.getDatabase()
      .prepare('SELECT * FROM accounts WHERE id = ?')
      .get(accountId) as AccountRow | undefined;
    return row ? this.toAccount(row) : undefined;
  }

  static async getAccountByEmail(email: string): Promise<CloudAccount | undefined> {
    const row = this.getDatabase()
      .prepare('SELECT * FROM accounts WHERE email = ? COLLATE NOCASE')
      .get(email) as AccountRow | undefined;
    return row ? this.toAccount(row) : undefined;
  }

  static async addAccount(account: CloudAccount): Promise<void> {
    this.writeAccount(CloudAccountSchema.parse(account));
  }

  /** Guard ordinary ingestion; exact offline rollback continues to use addAccount. */
  static async importAccount(account: CloudAccount): Promise<CloudAccount> {
    const candidate = CloudAccountSchema.parse(account);
    return this.getDatabase().transaction(() => {
      const previous = this.getDatabase().prepare('SELECT * FROM accounts WHERE id = ?').get(candidate.id) as AccountRow | undefined;
      if (previous) {
        const current = this.toAccount(previous);
        if (current.status === 'expired' || needsAccountReview(current)) {
          candidate.status = current.status;
          candidate.status_reason = current.status_reason;
          candidate.quota = current.quota;
          candidate.is_active = current.is_active;
        }
      }
      this.writeAccount(candidate);
      return this.toAccount(this.getDatabase().prepare('SELECT * FROM accounts WHERE id = ?').get(candidate.id) as AccountRow);
    })();
  }

  private static writeAccount(validated: CloudAccount): void {
    this.getDatabase()
      .prepare(`
        INSERT INTO accounts (
          id, provider, email, name, avatar_url, token_json, quota_json,
          created_at, last_used, status, status_reason, is_active, proxy_url
        ) VALUES (
          @id, @provider, @email, @name, @avatarUrl, @tokenJson, @quotaJson,
          @createdAt, @lastUsed, @status, @statusReason, @isActive, @proxyUrl
        )
        ON CONFLICT(id) DO UPDATE SET
          provider = excluded.provider,
          email = excluded.email,
          name = excluded.name,
          avatar_url = excluded.avatar_url,
          token_json = excluded.token_json,
          quota_json = excluded.quota_json,
          last_used = excluded.last_used,
          status = excluded.status,
          status_reason = excluded.status_reason,
          is_active = excluded.is_active,
          proxy_url = excluded.proxy_url
      `)
      .run({
        id: validated.id,
        provider: validated.provider,
        email: validated.email,
        name: validated.name ?? null,
        avatarUrl: validated.avatar_url ?? null,
        tokenJson: encryptJson(validated.token),
        quotaJson: validated.quota ? encryptJson(validated.quota) : null,
        createdAt: validated.created_at,
        lastUsed: validated.last_used,
        status: validated.status ?? 'active',
        statusReason: validated.status_reason ?? null,
        isActive: validated.is_active ? 1 : 0,
        proxyUrl: validated.proxy_url ?? null,
      });
  }

  static async removeAccount(accountId: string): Promise<void> {
    this.getDatabase().transaction(() => {
      this.getDatabase().prepare('DELETE FROM account_access_checks WHERE account_id = ?').run(accountId);
      this.getDatabase().prepare('DELETE FROM accounts WHERE id = ?').run(accountId);
    })();
  }

  static getAccessCheck(accountId: string): AccountAccessCheck | null {
    const row = this.getDatabase().prepare('SELECT result_json FROM account_access_checks WHERE account_id = ?').get(accountId) as { result_json: string } | undefined;
    return row ? JSON.parse(row.result_json) as AccountAccessCheck : null;
  }

  static getAccessCheckIdentity(accountId: string): string | undefined {
    const row = this.getDatabase().prepare('SELECT * FROM accounts WHERE id = ?').get(accountId) as AccountRow | undefined;
    return row ? accountAccessCheckIdentity(this.toAccount(row)) : undefined;
  }

  static saveAccessCheck(result: AccountAccessCheck, expectedIdentity?: string): boolean {
    if (expectedIdentity !== undefined && this.getAccessCheckIdentity(result.account_id) !== expectedIdentity) return false;
    this.getDatabase().prepare(`INSERT INTO account_access_checks (account_id, result_json)
      SELECT id, ? FROM accounts WHERE id = ?
      ON CONFLICT(account_id) DO UPDATE SET result_json = excluded.result_json`)
      .run(JSON.stringify(result), result.account_id);
    return true;
  }

  static async suspendAccount(accountId: string): Promise<void> {
    const changed = this.getDatabase().prepare("UPDATE accounts SET status = 'expired', status_reason = 'tos_violation', is_active = 0 WHERE id = ?").run(accountId);
    if (changed.changes !== 1) throw new Error('Account suspension did not update one existing account');
  }

  static async enableAccount(accountId: string, confirmReview: boolean): Promise<'enabled' | 'review_required' | 'missing'> {
    return this.getDatabase().transaction(() => {
      const row = this.getDatabase().prepare('SELECT * FROM accounts WHERE id = ?').get(accountId) as AccountRow | undefined;
      if (!row) return 'missing' as const;
      if (!confirmReview && needsAccountReview(this.toAccount(row))) return 'review_required' as const;
      this.getDatabase().prepare("UPDATE accounts SET status = 'active', status_reason = NULL WHERE id = ?").run(accountId);
      return 'enabled' as const;
    })();
  }

  static async updateToken(accountId: string, token: CloudAccount['token']): Promise<void> {
    this.getDatabase()
      .prepare('UPDATE accounts SET token_json = ? WHERE id = ?')
      .run(encryptJson(token), accountId);
  }

  static updateTokenIfCurrent(
    accountId: string,
    token: CloudAccount['token'],
    isCurrent: () => boolean,
  ): boolean {
    const statement = this.getDatabase().prepare('UPDATE accounts SET token_json = ? WHERE id = ?');
    const encryptedToken = encryptJson(token);
    if (!isCurrent()) {
      return false;
    }
    statement.run(encryptedToken, accountId);
    return true;
  }

  static async updateQuota(accountId: string, quota: CloudQuotaData): Promise<void> {
    this.getDatabase()
      .prepare('UPDATE accounts SET quota_json = ? WHERE id = ?')
      .run(encryptJson(quota), accountId);
  }

  static updateQuotaIfCurrent(
    accountId: string,
    quota: CloudQuotaData,
    isCurrent: () => boolean,
  ): boolean {
    if (!isCurrent()) {
      return false;
    }
    this.getDatabase()
      .prepare('UPDATE accounts SET quota_json = ? WHERE id = ?')
      .run(encryptJson(quota), accountId);
    return true;
  }

  static async updateLastUsed(accountId: string, lastUsed: number): Promise<void> {
    this.getDatabase()
      .prepare('UPDATE accounts SET last_used = ? WHERE id = ?')
      .run(lastUsed, accountId);
  }

  static updateLastUsedIfCurrent(
    accountId: string,
    lastUsed: number,
    isCurrent: () => boolean,
  ): boolean {
    const statement = this.getDatabase().prepare('UPDATE accounts SET last_used = ? WHERE id = ?');
    if (!isCurrent()) {
      return false;
    }
    statement.run(lastUsed, accountId);
    return true;
  }

  static async updateStatus(
    accountId: string,
    status: CloudAccount['status'],
    statusReason?: string,
  ): Promise<void> {
    this.getDatabase()
      .prepare('UPDATE accounts SET status = ?, status_reason = ? WHERE id = ?')
      .run(status, statusReason ?? null, accountId);
  }
}
