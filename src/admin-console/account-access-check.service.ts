import { randomInt } from 'node:crypto';
import { NotFoundException } from '@nestjs/common';
import type { CloudAccount } from '@/modules/cloud-account/types';
import { accountAccessCheckIdentity, type AccountAccessCheck } from '@/modules/cloud-account/access-check';
import { CloudAccountRepo } from '@/modules/cloud-account/persistence/cloudHandler';
import { GoogleAPIService } from '@/modules/cloud-account/services/GoogleAPIService';
import { runWithGoTransportKey } from '@/modules/proxy-gateway/server/go-upstream-transport';
import { fetchNativeSpeechModels } from '@/modules/proxy-gateway/server/speech/native-speech-catalog';
import { nativeSpeechProbeRunner, type probeNativeSpeechHandshake } from '@/modules/proxy-gateway/server/speech/native-speech-probe';
import { getServerConfig } from '@/server/server-config';
import { logger } from '@/shared/logging/logger';

type ProbeResult = Pick<AccountAccessCheck, 'outcome' | 'reason' | 'message' | 'evidence'>;
const CHECK_TIMEOUT_MS = 24000;
const FRESH_LIVE_ACCESS_MS = 30 * 60_000;

function resolveSpeechProxyUrl(account: CloudAccount): string | undefined {
  const accountProxy = account.token.upstream_proxy_url || account.proxy_url;
  if (accountProxy) return accountProxy;
  const configured = getServerConfig()?.upstream_proxy;
  if (configured?.enabled && configured.url) return configured.url;
  return (
    process.env.HTTPS_PROXY?.trim()
    || process.env.https_proxy?.trim()
    || process.env.HTTP_PROXY?.trim()
    || process.env.http_proxy?.trim()
    || undefined
  );
}

export interface AccountAccessCheckDeps {
  fetchSpeechModels?: typeof fetchNativeSpeechModels;
  probeSpeech?: typeof probeNativeSpeechHandshake;
}

export class AccountAccessCheckService {
  private readonly pending = new Map<string, Promise<AccountAccessCheck>>();
  private batch?: Promise<{ results: AccountAccessCheck[] }>;
  private readonly fetchSpeechModels: typeof fetchNativeSpeechModels;
  private readonly probeSpeech: typeof probeNativeSpeechHandshake;

  constructor(deps: AccountAccessCheckDeps = {}) {
    this.fetchSpeechModels = deps.fetchSpeechModels ?? fetchNativeSpeechModels;
    this.probeSpeech = deps.probeSpeech ?? ((options) => nativeSpeechProbeRunner.probe(options));
  }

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
    const speechProxyUrl = resolveSpeechProxyUrl(account);
    let token = account.token;
    let stage: 'oauth' | 'speech' = 'oauth';
    let speechModel: string | undefined;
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

      stage = 'speech';
      const loadModels = () => runWithGoTransportKey(transportKey, () =>
        this.fetchSpeechModels(token.access_token, token.project_id, speechProxyUrl, signal),
      );
      let models: string[];
      try {
        models = await loadModels();
      } catch (err) {
        if (err instanceof Error && /HTTP 401\b/.test(err.message)) {
          stage = 'oauth';
          await refresh();
          stage = 'speech';
          models = await loadModels();
        } else {
          throw err;
        }
      }
      speechModel = models[0];
      if (!speechModel) {
        return {
          outcome: 'inconclusive',
          reason: 'speech_model_unavailable',
          message: 'Каталог моделей Speech-to-Text не вернул доступных моделей для этого аккаунта.',
          evidence: { stage },
        };
      }

      // CloudCode's companion project is not a consumer speech billing project.
      const speechProjectId = token.is_gcp_tos ? token.project_id : undefined;
      const runSpeechHandshake = () => this.probeSpeech({
        accessToken: token.access_token,
        model: speechModel!,
        projectId: speechProjectId,
        upstreamProxyUrl: speechProxyUrl,
        signal,
      });

      let outcome = await runSpeechHandshake();
      if (outcome.kind === 'unauthenticated') {
        stage = 'oauth';
        await refresh();
        stage = 'speech';
        outcome = await runSpeechHandshake();
      }

      if (outcome.kind === 'ready') {
        return {
          outcome: 'working',
          reason: 'speech_handshake_succeeded',
          message: 'Проверка через Speech-to-Text прошла успешно (без текстовой генерации и расхода квоты). Состояние аккаунта сохранено.',
          evidence: { stage, model: speechModel, http_status: outcome.httpStatus },
        };
      }
      if (outcome.kind === 'tos_violation') {
        return {
          outcome: 'banned',
          reason: 'tos_violation',
          message: 'Google явно сообщает об ограничении аккаунта за нарушение условий использования (Speech-to-Text).',
          evidence: { stage, model: speechModel, http_status: 403, rule_id: 'google.tos.violation' },
        };
      }
      if (outcome.kind === 'validation_required') {
        return {
          outcome: 'inconclusive',
          reason: 'validation_required',
          message: 'Google требует подтвердить аккаунт (VALIDATION_REQUIRED). Это не перманентный бан: пройдите проверку Google по ссылке или войдите в этот аккаунт в браузере/IDE.',
          evidence: {
            stage,
            model: speechModel,
            http_status: 403,
            rule_id: 'google.account.validation-required',
            ...(outcome.validationUrl ? { validation_url: outcome.validationUrl } : {}),
          },
        };
      }
      if (outcome.kind === 'scope_required') {
        return {
          outcome: 'inconclusive',
          reason: 'speech_scope_required',
          message: 'У OAuth-токена аккаунта нет разрешения aicode для Speech-to-Text.',
          evidence: { stage, model: speechModel, http_status: 403 },
        };
      }
      if (outcome.kind === 'unauthenticated') {
        return {
          outcome: 'inconclusive',
          reason: 'authentication',
          message: 'Google отклонил авторизацию OAuth при проверке Speech-to-Text.',
          evidence: { stage, model: speechModel, http_status: 401 },
        };
      }
      const reason = outcome.kind === 'grpc_error'
        ? (outcome.grpcStatus === 8 ? 'quota' : outcome.grpcStatus === 7 ? 'permission-denied' : 'speech_grpc_error')
        : outcome.kind === 'invalid_response'
          ? 'invalid_speech_response'
          : 'speech_http_error';
      const detail = outcome.kind === 'grpc_error'
        ? ` (gRPC ${outcome.grpcStatus})`
        : outcome.kind === 'http_error'
          ? ` (HTTP ${outcome.httpStatus})`
          : '';
      logger.warn(
        `[AccountAccessCheck] Speech probe inconclusive: account=${account.id.slice(0, 8)} kind=${outcome.kind} http=${outcome.httpStatus} grpc=${'grpcStatus' in outcome ? outcome.grpcStatus : 'none'}`,
      );
      return {
        outcome: 'inconclusive',
        reason,
        message: `Проверка Speech-to-Text не подтвердила доступ аккаунта${detail}. Состояние аккаунта сохранено.`,
        evidence: { stage, model: speechModel, http_status: outcome.httpStatus },
      };
    } catch (error) {
      const revoked = stage === 'oauth' && error instanceof Error && error.message === 'OAUTH_INVALID_GRANT';
      if (!revoked) {
        logger.warn(
          `[AccountAccessCheck] Speech probe threw: account=${account.id.slice(0, 8)} stage=${stage} aborted=${signal.aborted} error=${error instanceof Error ? error.name : 'unknown'}`,
        );
      }
      return {
        outcome: 'inconclusive',
        reason: signal.aborted ? 'timeout' : revoked ? 'oauth_revoked' : stage === 'oauth' ? 'oauth_failed' : 'request_failed',
        message: revoked
          ? 'Обновление OAuth отклонено (invalid_grant); проверить Speech-to-Text не удалось.'
          : 'Проверка Speech-to-Text не подтвердила доступ аккаунта. Состояние аккаунта сохранено.',
        evidence: { stage, ...(speechModel ? { model: speechModel } : {}) },
      };
    }
  }
}
