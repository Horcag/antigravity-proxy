import { AccountAccessCheckService } from './account-access-check.service';
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { AdminService } from '@/admin/admin.service';
import { CloudAccountRepo } from '@/modules/cloud-account/persistence/cloudHandler';
import { CloudAccountExportSchema } from '@/modules/cloud-account/types';
import { needsAccountReview } from '@/modules/cloud-account/account-review';
export { needsAccountReview } from '@/modules/cloud-account/account-review';
import { ConfigManager } from '@/modules/config/ipc/manager';
import { AccountLeaseService } from '@/modules/proxy-gateway/server/account-lease.service';
import { getServerConfig } from '@/server/server-config';

const cpaAccount = z.object({
  type: z.literal('antigravity').optional(), provider: z.literal('google').optional(),
  email: z.string().trim().min(1), name: z.string().optional(),
  refresh_token: z.string().min(1), access_token: z.string().optional(),
  expiry: z.string().datetime({ offset: true }).optional(), expired: z.string().datetime({ offset: true }).optional(),
  project_id: z.string().optional(), disabled: z.boolean().optional(),
});
@Injectable()
export class ConsoleAccountsService {
  private readonly accessChecks = new AccountAccessCheckService();
  checkAccess(id: string, options?: { verifyGeneration?: boolean }) { return this.accessChecks.check(id, options); }
  checkAllAccess() { return this.accessChecks.checkAll(); }
  constructor(private readonly admin: AdminService, private readonly leases: AccountLeaseService) {}
  private currentConfig() { return getServerConfig() ?? ConfigManager.loadConfig().proxy; }
  async list() {
    const preferredAccountId = (await this.admin.getPreferredAccount()).preferred_account_id;
    const activeSessionCounts = this.leases.getActiveSessionCountsByAccount?.() ?? new Map<string, number>();
    const nativeSessionCounts = CloudAccountRepo.countNativeSessionPinsByAccount();
    const nativeClient = this.leases.getNativeClientIdentity?.() ?? null;
    return (await this.admin.listAccounts()).map((account) => ({
      id: account.id, name: account.name ?? account.email, email: account.email, provider: account.provider,
      status: account.status, status_reason: account.status_reason, disabled: account.status === 'expired',
      review_required: needsAccountReview(account), quota: account.quota, created_at: account.created_at,
      last_used: account.last_used, access_check: CloudAccountRepo.getAccessCheck(account.id),
      is_preferred: preferredAccountId === account.id,
      is_native_client: Boolean(nativeClient?.accountId && nativeClient.accountId === account.id),
      active_sessions: activeSessionCounts.get(account.id) ?? 0,
      native_pinned_sessions: nativeSessionCounts.get(account.id) ?? 0,
    }));
  }
  async getPreferred() {
    const preferred = await this.admin.getPreferredAccount();
    const activeSessions = this.leases.listActiveSessions?.() ?? [];
    const nativeCounts = CloudAccountRepo.countNativeSessionPinsByAccount();
    const nativeIdentity = this.leases.getNativeClientIdentity?.() ?? null;
    let totalNativePins = 0;
    for (const count of nativeCounts.values()) totalNativePins += count;
    return {
      ...preferred,
      native_session_pinning: Boolean(this.currentConfig().native_session_pinning),
      active_sessions: activeSessions,
      total_active_sessions: activeSessions.length,
      total_native_pinned_sessions: totalNativePins,
      native_client: nativeIdentity
        ? {
            account_id: nativeIdentity.accountId,
            email: nativeIdentity.email,
            detected_at: nativeIdentity.detectedAt,
            source: nativeIdentity.source,
          }
        : null,
    };
  }
  async setPreferred(body: unknown) {
    const parsed = z.object({
      account_id: z.string().trim().min(1),
      repin_sessions: z.boolean().optional().default(true),
    }).strict().safeParse(body);
    if (!parsed.success) throw new BadRequestException('Expected account_id string');
    const account = await CloudAccountRepo.getAccount(parsed.data.account_id);
    if (!account) throw new NotFoundException('Account not found');
    if (account.status === 'expired') throw new ConflictException('Cannot pin a disabled account');
    const result = await this.admin.setPreferredAccount(account.id);
    const repinnedSessions = parsed.data.repin_sessions ? (this.leases.repinAllSessions?.(account.id) ?? 0) : 0;
    const repinnedNativeSessions = parsed.data.repin_sessions ? CloudAccountRepo.repinNativeSessions(account) : 0;
    return { ...result, repinned_sessions: repinnedSessions, repinned_native_sessions: repinnedNativeSessions };
  }
  async clearPreferred() {
    return this.admin.clearPreferredAccount();
  }
  async repinSession(body: unknown) {
    const parsed = z.object({
      session_key: z.string().trim().min(1).max(300),
      account_id: z.string().trim().min(1),
    }).strict().safeParse(body);
    if (!parsed.success) throw new BadRequestException('Expected session_key and account_id');
    const account = await CloudAccountRepo.getAccount(parsed.data.account_id);
    if (!account) throw new NotFoundException('Account not found');
    if (account.status === 'expired') throw new ConflictException('Cannot pin session to a disabled account');
    const repinned = this.leases.repinSession?.(parsed.data.session_key, account.id) ?? false;
    if (!repinned) throw new BadRequestException('Session key must be a verified session identifier');
    const hasNativePin = CloudAccountRepo.nativeSessionAccount(parsed.data.session_key) !== undefined;
    const nativeUpdated = hasNativePin || Boolean(this.currentConfig().native_session_pinning)
      ? CloudAccountRepo.repinNativeSession(parsed.data.session_key, account)
      : false;
    return { repinned: true, session_key: parsed.data.session_key, account_id: account.id, native_updated: nativeUpdated };
  }
  async setDisabled(id: string, body: unknown) {
    const result = z.object({ disabled: z.boolean(), confirmReview: z.boolean().optional() }).strict().safeParse(body);
    if (!result.success) throw new BadRequestException('Expected disabled boolean');
    const account = await CloudAccountRepo.getAccount(id);
    if (!account) throw new NotFoundException('Account not found');
    if (!result.data.disabled && needsAccountReview(account) && result.data.confirmReview !== true) {
      throw new ConflictException('Account requires explicit review confirmation before enabling');
    }
    if (result.data.disabled) {
      await CloudAccountRepo.updateStatus(id, 'expired', account.status_reason ?? 'operator_disabled');
    } else {
      const revision = await this.leases.waitForAccountSuspension?.(id);
      if (this.leases.isAccountSuspensionFenced?.(id) && result.data.confirmReview !== true) {
        throw new ConflictException('Account requires explicit review confirmation before enabling');
      }
      // Check snapshot currency immediately before the synchronous SQLite activation.
      if (revision && !revision.isCurrent()) throw new ConflictException('Account was suspended again; review the current state before enabling');
      const enabled = await CloudAccountRepo.enableAccount(id, result.data.confirmReview === true);
      if (enabled === 'missing') throw new NotFoundException('Account not found');
      if (enabled === 'review_required') throw new ConflictException('Account requires explicit review confirmation before enabling');
      if (result.data.confirmReview === true && revision !== undefined) this.leases.clearAccountSuspensionAfterReview?.(id, revision);
    }
    await this.leases.reloadAllAccounts();
    return (await this.list()).find((a) => a.id === id);
  }
  async import(body: unknown) {
    let candidate = body;
    const record = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : null;
    if (record && 'refresh_token' in record) {
      const parsed = cpaAccount.safeParse(record);
      if (!parsed.success) throw new BadRequestException('Invalid Antigravity auth file');
      const input = parsed.data;
      const expiry = input.expiry ?? input.expired;
      candidate = { version: '1.0', exportedAt: Math.floor(Date.now() / 1000), accounts: [{
        provider: 'google', email: input.email, name: input.name,
        token: { access_token: input.access_token ?? '', refresh_token: input.refresh_token, token_type: 'Bearer',
          expires_in: 3600, expiry_timestamp: expiry ? Math.floor(Date.parse(expiry) / 1000) : 0,
          email: input.email, project_id: input.project_id },
        ...(input.disabled ? { status: 'expired', status_reason: 'operator_disabled' } : {}),
      }] };
    } else if (record && !('version' in record)) {
      candidate = { version: '1.0', exportedAt: Math.floor(Date.now() / 1000), accounts: record.accounts };
    }
    const parsed = CloudAccountExportSchema.safeParse(candidate);
    if (!parsed.success) throw new BadRequestException('Invalid account import payload');
    // Validate and inspect the complete payload before AdminService can write its first entry.
    for (const account of parsed.data.accounts) {
      if (!account.token?.refresh_token || !account.email.trim()) throw new BadRequestException('Every imported account requires email and refresh token');
      const existing = await CloudAccountRepo.getAccountByEmail(account.email);
      if (existing && (existing.status === 'expired' || needsAccountReview(existing))) {
        account.status = existing.status;
        account.status_reason = existing.status_reason;
        account.quota = existing.quota;
      }
    }
    const result = await this.admin.importAccounts(parsed.data);
    return { imported: result.imported, skipped: result.skipped, accounts: await this.list() };
  }
}
