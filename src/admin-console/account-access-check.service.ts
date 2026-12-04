import { randomInt } from 'node:crypto';
import { NotFoundException } from '@nestjs/common';
import type { CloudAccount } from '@/modules/cloud-account/types';
import { accountAccessCheckIdentity, type AccountAccessCheck } from '@/modules/cloud-account/access-check';
import { CloudAccountRepo } from '@/modules/cloud-account/persistence/cloudHandler';
import { GoogleAPIService } from '@/modules/cloud-account/services/GoogleAPIService';
import { GeminiClient } from '@/modules/proxy-gateway/server/clients/gemini.client';
import { fetchWithGoTransport, runWithGoTransportKey } from '@/modules/proxy-gateway/server/go-upstream-transport';
import { buildUserAgent, resolveEffectiveUpstreamVersion } from '@/modules/proxy-gateway/server/request-user-agent';
import { classifyUpstreamFailure } from '@/modules/proxy-gateway/server/upstream-failure';

type ProbeResult = Pick<AccountAccessCheck, 'outcome' | 'reason' | 'message' | 'evidence'>;
const MAX_BODY_BYTES = 65536;
const CHECK_TIMEOUT_MS = 24000;
const FRESH_LIVE_ACCESS_MS = 30 * 60_000;

interface LoadCodeAssistTier {
  id?: string;
  name?: string;
}

interface LoadCodeAssistIneligibleTier {
  reasonCode?: string;
  reasonMessage?: string;
  validationUrl?: string;
}

interface LoadCodeAssistPayload {
  cloudaicompanionProject?: unknown;
  currentTier?: LoadCodeAssistTier;
  paidTier?: LoadCodeAssistTier;
  allowedTiers?: LoadCodeAssistTier[];
  ineligibleTiers?: LoadCodeAssistIneligibleTier[];
  error?: unknown;
}

function toSafeValidationUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'https:') return undefined;
    if (!/(^|\.)google\.com$/i.test(parsed.hostname)) return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function classifyLoadCodeAssistOk(payload: unknown): ProbeResult | null {
  if (!payload || typeof payload !== 'object') return null;
  const record = payload as LoadCodeAssistPayload;
  if (record.error) return null;

  const ineligible = Array.isArray(record.ineligibleTiers) ? record.ineligibleTiers : [];
  for (const tier of ineligible) {
    const code = typeof tier?.reasonCode === 'string' ? tier.reasonCode.trim() : '';
    const msg = typeof tier?.reasonMessage === 'string' ? tier.reasonMessage.trim() : '';
    const combined = `${code} ${msg}`.toLowerCase();
    if (/tos_violation|violation of terms of service/i.test(combined)) {
      return {
        outcome: 'banned',
        reason: 'tos_violation',
        message: 'Google сообщает об ограничении аккаунта за нарушение условий использования (loadCodeAssist).',
        evidence: { stage: 'load_code_assist', http_status: 200, rule_id: 'google.tos.violation' },
      };
    }
    if (/validation_required/i.test(combined)) {
      const validationUrl = toSafeValidationUrl(tier?.validationUrl)
        ?? toSafeValidationUrl(/https:\/\/[^\s"'<>]+/.exec(msg)?.[0]);
      return {
        outcome: 'inconclusive',
        reason: 'validation_required',
        message: 'Google требует подтвердить аккаунт (VALIDATION_REQUIRED). Это не перманентный бан: пройдите проверку Google по ссылке или войдите в этот аккаунт в браузере/IDE.',
        evidence: {
          stage: 'load_code_assist',
          http_status: 200,
          rule_id: 'google.account.validation-required',
          ...(validationUrl ? { validation_url: validationUrl } : {}),
        },
      };
    }
  }

  const hasActiveTier = Boolean(
    (typeof record.cloudaicompanionProject === 'string' && record.cloudaicompanionProject.trim())
    || (typeof record.paidTier?.id === 'string' && record.paidTier.id.trim())
    || (typeof record.paidTier?.name === 'string' && record.paidTier.name.trim())
    || (typeof record.currentTier?.id === 'string' && record.currentTier.id.trim())
    || (typeof record.currentTier?.name === 'string' && record.currentTier.name.trim())
    || (Array.isArray(record.allowedTiers) && record.allowedTiers.length > 0),
  );

  if (ineligible.length > 0 && !record.paidTier?.id && !record.paidTier?.name && !record.currentTier?.id && !record.currentTier?.name) {
    const reasonCode = ineligible.map((t) => t?.reasonCode).find((v): v is string => typeof v === 'string' && v.trim().length > 0);
    return {
      outcome: 'inconclusive',
      reason: 'account_ineligible',
      message: `Аккаунт ограничен по типу или тарифу Google (${reasonCode || 'INELIGIBLE'}).`,
      evidence: { stage: 'load_code_assist', http_status: 200, rule_id: 'google.account.ineligible' },
    };
  }

  if (!hasActiveTier) return null;

  return {
    outcome: 'working',
    reason: 'load_code_assist_succeeded',
    message: 'Проверка через loadCodeAssist прошла без генерации (TOS и ограничений не обнаружено). Состояние аккаунта сохранено.',
    evidence: { stage: 'load_code_assist', http_status: 200 },
  };
}

async function readBoundedBody(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_BODY_BYTES) throw new Error('RESPONSE_TOO_LARGE');
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export class AccountAccessCheckService {
  private readonly pending = new Map<string, Promise<AccountAccessCheck>>();
  private batch?: Promise<{ results: AccountAccessCheck[] }>;

  check(id: string): Promise<AccountAccessCheck> {
    const pending = this.pending.get(id);
    if (pending) return pending;
    const operation = this.run(id).finally(() => this.pending.delete(id));
    this.pending.set(id, operation);
    return operation;
  }

  checkAll(): Promise<{ results: AccountAccessCheck[] }> {
    if (this.batch) return this.batch;
    this.batch = (async () => {
      const results: AccountAccessCheck[] = [];
      const accounts = await CloudAccountRepo.getAccounts();
      const stagger = process.env.NODE_ENV !== 'test' && process.env.VITEST !== 'true';
      let probedCount = 0;
      const nowMs = Date.now();
      for (const account of accounts) {
        if (account.is_active) {
          const existing = CloudAccountRepo.getAccessCheck(account.id);
          const checkedMs = existing ? Date.parse(existing.checked_at) : NaN;
          if (
            existing
            && existing.outcome === 'working'
            && existing.evidence.stage === 'live_traffic'
            && Number.isFinite(checkedMs)
            && nowMs - checkedMs <= FRESH_LIVE_ACCESS_MS
          ) {
            results.push(existing);
            continue;
          }
        }
        if (stagger && probedCount > 0) {
          await new Promise((resolve) => setTimeout(resolve, randomInt(2500, 5001)));
        }
        probedCount += 1;
        try { results.push(await this.check(account.id)); }
        catch (error) { if (!(error instanceof NotFoundException)) throw error; }
      }
      return { results };
    })().finally(() => { this.batch = undefined; });
    return this.batch;
  }

  private async run(id: string): Promise<AccountAccessCheck> {
    const account = await CloudAccountRepo.getAccount(id);
    if (!account) throw new NotFoundException('Account not found');
    const previous = CloudAccountRepo.getAccessCheck(id);
    const baselineBan = /^(?:gcp_)?tos_violation$/i.test(account.status_reason ?? '');
    const priorBan = previous?.outcome === 'banned' || (previous?.outcome !== 'working' && baselineBan);
    const identity = { value: accountAccessCheckIdentity(account) };
    const started = performance.now();
    const probe = await this.probe(account, identity);
    const duration_ms = Math.round(performance.now() - started);
    const previousReason = previous?.reason ?? (baselineBan ? 'tos_violation' : undefined);
    const sameEvidence = !previous || (previous.message === probe.message && (['stage', 'model', 'http_status', 'rule_id'] as const)
      .every((key) => previous.evidence[key] === probe.evidence[key]));
    const result: AccountAccessCheck = {
      account_id: id, ...probe, duration_ms, checked_at: new Date().toISOString(),
      comparison: probe.outcome === 'working' && priorBan ? 'restored'
        : previousReason === undefined ? 'first'
        : previousReason === probe.reason && sameEvidence && (!previous || previous.outcome === probe.outcome) ? 'same' : 'changed',
      ...(previousReason ? { previous_reason: previousReason } : {}),
      ...(previous ? { previous_checked_at: previous.checked_at } : {}),
    };
    if (!CloudAccountRepo.saveAccessCheck(result, identity.value)) {
      return { account_id: id, outcome: 'inconclusive', reason: 'account_changed', checked_at: result.checked_at, duration_ms,
        comparison: 'changed', message: 'Учётные данные аккаунта изменились во время проверки. Повторите проверку.', evidence: result.evidence };
    }
    return result;
  }

  private async probe(account: CloudAccount, identity: { value: string }): Promise<ProbeResult> {
    if (account.provider !== 'google') return { outcome: 'inconclusive', reason: 'unsupported_provider', message: 'Проверка доступа поддерживает только аккаунты Google.', evidence: { stage: 'configuration' } };
    const signal = AbortSignal.timeout(CHECK_TIMEOUT_MS);
    const proxyUrl = account.token.upstream_proxy_url || account.proxy_url;
    let token = account.token;
    let stage: 'oauth' | 'load_code_assist' = 'oauth';
    try {
      const transportKey = `account:${account.id}`;
      const refresh = async () => {
        const refreshed = await runWithGoTransportKey(transportKey, () =>
          GoogleAPIService.refreshAccessToken(token.refresh_token, proxyUrl, token.oauth_client_key, { signal, reportInvalidGrant: true }),
        );
        if (!refreshed.access_token || !Number.isFinite(refreshed.expires_in) || refreshed.expires_in <= 0) throw new Error('MALFORMED_OAUTH');
        token = { ...token, ...refreshed, refresh_token: refreshed.refresh_token || token.refresh_token,
          oauth_client_key: GoogleAPIService.normalizeRefreshedOAuthClientKey(token, refreshed.oauth_client_key),
          expiry_timestamp: Math.floor(Date.now() / 1000) + refreshed.expires_in };
        if (!CloudAccountRepo.updateTokenIfCurrent(account.id, token,
          () => CloudAccountRepo.getAccessCheckIdentity(account.id) === identity.value)) throw new Error('ACCOUNT_CHANGED');
        identity.value = accountAccessCheckIdentity({ ...account, token });
      };
      if (!token.access_token || token.expiry_timestamp <= Date.now() / 1000 + 30) await refresh();
      const discoveryVersion = resolveEffectiveUpstreamVersion();
      const userAgent = buildUserAgent(discoveryVersion);
      const endpoint = new GeminiClient().getOrderedInternalBaseUrls()[0];
      const probeLoadCodeAssist = () => fetchWithGoTransport(`${endpoint}:loadCodeAssist`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token.access_token}`, 'Content-Type': 'application/json', 'User-Agent': userAgent },
        body: JSON.stringify({
          metadata: {
            ideType: 'ANTIGRAVITY',
            ideVersion: discoveryVersion,
            ideName: 'antigravity',
          },
        }),
        signal, transportKey, proxyUrl, ...GoogleAPIService.getFetchOptions(proxyUrl),
      });
      stage = 'load_code_assist';
      let response = await probeLoadCodeAssist();
      if (response.status === 401) {
        await response.body?.cancel();
        stage = 'oauth';
        await refresh();
        stage = 'load_code_assist';
        response = await probeLoadCodeAssist();
      }
      const text = await readBoundedBody(response);
      let payload: unknown;
      try { payload = JSON.parse(text); } catch { /* Invalid success is inconclusive. */ }
      if (response.ok) {
        const okResult = classifyLoadCodeAssistOk(payload);
        if (okResult) return okResult;
        return {
          outcome: 'inconclusive',
          reason: 'invalid_access_response',
          message: 'Ответ loadCodeAssist не содержит данных о доступе аккаунта. Состояние аккаунта сохранено.',
          evidence: { stage, http_status: response.status },
        };
      }
      const headers: Record<string, string> = {};
      response.headers.forEach((value, key) => { headers[key] = value; });
      const evidence = classifyUpstreamFailure({ statusCode: response.status, headers, errorText: text });
      const banned = evidence.ruleId === 'google.tos.violation' && evidence.confidence === 'explicit';
      const validationRequired = evidence.ruleId === 'google.account.validation-required';
      const ineligible = evidence.ruleId === 'google.account.ineligible';
      const reason = banned ? 'tos_violation'
        : validationRequired ? 'validation_required'
        : ineligible ? 'account_ineligible'
        : evidence.category;
      const message = banned
        ? 'Google явно сообщает об ограничении аккаунта за нарушение условий использования.'
        : validationRequired
          ? 'Google требует подтвердить аккаунт (VALIDATION_REQUIRED). Это не перманентный бан: пройдите проверку Google по ссылке или войдите в этот аккаунт в браузере/IDE.'
          : ineligible
            ? `Аккаунт ограничен по типу или тарифу Google (${evidence.safeMessage}).`
            : `Доступ аккаунта не подтверждён. ${evidence.safeMessage}`;
      return {
        outcome: banned ? 'banned' : 'inconclusive',
        reason,
        message,
        evidence: {
          stage, http_status: response.status, rule_id: evidence.ruleId,
          ...(evidence.validationUrl ? { validation_url: evidence.validationUrl } : {}),
        },
      };
    } catch (error) {
      const revoked = stage === 'oauth' && error instanceof Error && error.message === 'OAUTH_INVALID_GRANT';
      return { outcome: 'inconclusive', reason: signal.aborted ? 'timeout' : revoked ? 'oauth_revoked' : stage === 'oauth' ? 'oauth_failed' : 'request_failed',
        message: revoked ? 'Обновление OAuth отклонено (invalid_grant); проверить доступ не удалось.' : 'Проверка не подтвердила доступ аккаунта. Состояние аккаунта сохранено.', evidence: { stage } };
    }
  }
}
