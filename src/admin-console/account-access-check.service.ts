import { randomInt, randomUUID } from 'node:crypto';
import { NotFoundException } from '@nestjs/common';
import type { CloudAccount } from '@/modules/cloud-account/types';
import { accountAccessCheckIdentity, type AccountAccessCheck } from '@/modules/cloud-account/access-check';
import { CloudAccountRepo } from '@/modules/cloud-account/persistence/cloudHandler';
import { GoogleAPIService } from '@/modules/cloud-account/services/GoogleAPIService';
import { GeminiClient } from '@/modules/proxy-gateway/server/clients/gemini.client';
import { fetchWithGoTransport, runWithGoTransportKey } from '@/modules/proxy-gateway/server/go-upstream-transport';
import { buildUserAgent, resolveEffectiveUpstreamVersion } from '@/modules/proxy-gateway/server/request-user-agent';
import { fetchNativeSpeechModels } from '@/modules/proxy-gateway/server/speech/native-speech-catalog';
import { nativeSpeechProbeRunner, type probeNativeSpeechHandshake } from '@/modules/proxy-gateway/server/speech/native-speech-probe';
import { classifyUpstreamFailure } from '@/modules/proxy-gateway/server/upstream-failure';
import { getServerConfig } from '@/server/server-config';
import { logger } from '@/shared/logging/logger';

type ProbeResult = Pick<AccountAccessCheck, 'outcome' | 'reason' | 'message' | 'evidence'>;
const MAX_BODY_BYTES = 65536;
const CHECK_TIMEOUT_MS = 24000;
const FRESH_LIVE_ACCESS_MS = 30 * 60_000;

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

function hasGeneratedText(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object') return false;
  const record = payload as { response?: unknown; candidates?: unknown; error?: unknown };
  if (record.error) return false;
  if (record.response !== undefined) return hasGeneratedText(record.response);
  return Array.isArray(record.candidates) && record.candidates.some((candidate: unknown) => {
    if (!candidate || typeof candidate !== 'object') return false;
    const content = (candidate as { content?: { role?: unknown; parts?: unknown } }).content;
    if (content?.role !== undefined && content.role !== 'model') return false;
    const parts = content?.parts;
    return Array.isArray(parts) && parts.some((part: unknown) => Boolean(part && typeof part === 'object'
      && typeof (part as { text?: unknown }).text === 'string' && (part as { thought?: unknown }).thought !== true && (part as { text: string }).text.trim()));
  });
}

function pickGenerationProbeModel(account: CloudAccount): string {
  const models = Object.keys(account.quota?.models ?? {})
    .map((name) => account.quota?.model_forwarding_rules?.[name] || name)
    .filter((name) => /^gemini.*flash/i.test(name) && !/image/i.test(name))
    .sort((a, b) => Number(!/flash-lite/i.test(a)) - Number(!/flash-lite/i.test(b)) || b.localeCompare(a, 'en', { numeric: true }));
  return models.includes('gemini-3.5-flash-lite') ? 'gemini-3.5-flash-lite' : models[0] ?? 'gemini-3.5-flash-lite';
}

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

export interface AccountAccessCheckOptions {
  verifyGeneration?: boolean;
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

  check(id: string, options: AccountAccessCheckOptions = {}): Promise<AccountAccessCheck> {
    const verifyGeneration = Boolean(options.verifyGeneration);
    const key = `${id}:${verifyGeneration ? 'gen' : 'std'}`;
    const pending = this.pending.get(key);
    if (pending) return pending;
    const operation = this.run(id, verifyGeneration).finally(() => this.pending.delete(key));
    this.pending.set(key, operation);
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

  private async run(id: string, verifyGeneration = false): Promise<AccountAccessCheck> {
    const account = await CloudAccountRepo.getAccount(id);
    if (!account) throw new NotFoundException('Account not found');
    const previous = CloudAccountRepo.getAccessCheck(id);
    const baselineBan = /^(?:gcp_)?tos_violation$/i.test(account.status_reason ?? '');
    const priorBan = previous?.outcome === 'banned' || (previous?.outcome !== 'working' && baselineBan);
    const identity = { value: accountAccessCheckIdentity(account) };
    const started = performance.now();
    const probe = await this.probe(account, identity, previous, verifyGeneration);
    const duration_ms = Math.round(performance.now() - started);
    const previousReason = previous?.reason ?? (baselineBan ? 'tos_violation' : undefined);
    const sameEvidence = !previous || (previous.message === probe.message && (['stage', 'model', 'http_status', 'rule_id', 'validation_url'] as const)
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

  private async probe(
    account: CloudAccount,
    identity: { value: string },
    previous: AccountAccessCheck | null = null,
    verifyGeneration = false,
  ): Promise<ProbeResult> {
    if (account.provider !== 'google') return { outcome: 'inconclusive', reason: 'unsupported_provider', message: 'Проверка доступа поддерживает только аккаунты Google.', evidence: { stage: 'configuration' } };
    const signal = AbortSignal.timeout(CHECK_TIMEOUT_MS);
    const proxyUrl = account.token.upstream_proxy_url || account.proxy_url;
    const speechProxyUrl = resolveSpeechProxyUrl(account);
    let token = account.token;
    let stage: 'oauth' | 'speech' | 'generation' = 'oauth';
    let speechModel: string | undefined;
    let generationModel: string | undefined;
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

      const runGenerationFallback = async (fallbackNote: string): Promise<ProbeResult> => {
        const model = pickGenerationProbeModel(account);
        generationModel = model;
        const userAgent = buildUserAgent(resolveEffectiveUpstreamVersion());
        const endpoint = new GeminiClient().getOrderedInternalBaseUrls()[0];
        const generate = () => fetchWithGoTransport(`${endpoint}:generateContent`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token.access_token}`, 'Content-Type': 'application/json', 'User-Agent': userAgent },
          body: JSON.stringify({
            requestId: randomUUID(),
            model,
            userAgent,
            requestType: 'agent',
            ...(token.project_id ? { project: token.project_id } : {}),
            enabledCreditTypes: ['GOOGLE_ONE_AI'],
            request: { contents: [{ role: 'user', parts: [{ text: 'Reply OK.' }] }], generationConfig: { maxOutputTokens: 16, temperature: 0 } },
          }),
          signal, transportKey, proxyUrl, ...GoogleAPIService.getFetchOptions(proxyUrl),
        });
        stage = 'generation';
        let response = await generate();
        if (response.status === 401) {
          await response.body?.cancel();
          stage = 'oauth';
          await refresh();
          stage = 'generation';
          response = await generate();
        }
        const text = await readBoundedBody(response);
        let payload: unknown;
        try { payload = JSON.parse(text); } catch { /* Invalid success is inconclusive. */ }
        if (response.ok && hasGeneratedText(payload)) {
          return {
            outcome: 'working',
            reason: 'generation_succeeded',
            message: `${fallbackNote} Генерация выбранной моделью прошла успешно. Состояние аккаунта сохранено.`,
            evidence: { stage: 'generation', model, http_status: response.status },
          };
        }
        const headers: Record<string, string> = {};
        response.headers.forEach((value, key) => { headers[key] = value; });
        const evidence = classifyUpstreamFailure({ statusCode: response.status, headers, errorText: text, modelName: model });
        const banned = evidence.ruleId === 'google.tos.violation' && evidence.confidence === 'explicit';
        const validationRequired = evidence.ruleId === 'google.account.validation-required';
        const ineligible = evidence.ruleId === 'google.account.ineligible';
        const reason = banned ? 'tos_violation'
          : validationRequired ? 'validation_required'
          : ineligible ? 'account_ineligible'
          : response.ok && evidence.category === 'unknown' ? 'invalid_generation_response'
          : evidence.category;
        const message = banned
          ? 'Google явно сообщает об ограничении аккаунта за нарушение условий использования.'
          : validationRequired
            ? 'Google требует подтвердить аккаунт (VALIDATION_REQUIRED). Это не перманентный бан: пройдите проверку Google по ссылке или войдите в этот аккаунт в браузере/IDE.'
            : ineligible
              ? `Аккаунт ограничен по типу или тарифу Google (${evidence.safeMessage}).`
              : `Доступ к генерации не подтверждён. ${evidence.safeMessage}`;
        return {
          outcome: banned ? 'banned' : 'inconclusive',
          reason,
          message,
          evidence: {
            stage: 'generation', model, http_status: response.status, rule_id: evidence.ruleId,
            ...(evidence.validationUrl ? { validation_url: evidence.validationUrl } : {}),
          },
        };
      };

      if (verifyGeneration) {
        return await runGenerationFallback('Выполнен прямой тест генерации по запросу оператора.');
      }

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
          if (verifyGeneration) {
        return await runGenerationFallback('Выполнен прямой тест генерации по запросу оператора.');
      }

      stage = 'speech';
          models = await loadModels();
        } else {
          throw err;
        }
      }
      speechModel = models[0];
      if (!speechModel) {
        return await runGenerationFallback('Speech-to-Text модель недоступна, выполнен резервный тест генерации.');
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
        if (verifyGeneration) {
        return await runGenerationFallback('Выполнен прямой тест генерации по запросу оператора.');
      }

      stage = 'speech';
        outcome = await runSpeechHandshake();
      }

      if (outcome.kind === 'ready') {
        if (previous?.reason === 'validation_required' || previous?.reason === 'account_ineligible') {
          return await runGenerationFallback(
            'Speech-to-Text ответил 200, но ранее требовалась проверка генерации — выполнен тест генерации.',
          );
        }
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
        return await runGenerationFallback('У старого OAuth-токена нет scope aicode, выполнен резервный тест генерации.');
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
      const reportedModel = generationModel ?? speechModel;
      if (!revoked) {
        logger.warn(
          `[AccountAccessCheck] Probe threw: account=${account.id.slice(0, 8)} stage=${stage} aborted=${signal.aborted} error=${error instanceof Error ? error.name : 'unknown'}`,
        );
      }
      return {
        outcome: 'inconclusive',
        reason: signal.aborted ? 'timeout' : revoked ? 'oauth_revoked' : stage === 'oauth' ? 'oauth_failed' : 'request_failed',
        message: revoked
          ? 'Обновление OAuth отклонено (invalid_grant); проверить доступ не удалось.'
          : 'Проверка не подтвердила доступ аккаунта. Состояние аккаунта сохранено.',
        evidence: { stage, ...(reportedModel ? { model: reportedModel } : {}) },
      };
    }
  }
}
