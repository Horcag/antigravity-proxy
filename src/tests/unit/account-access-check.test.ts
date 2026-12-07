import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountAccessCheckService } from '@/admin-console/account-access-check.service';
import {
  recordPassiveAccessCheckFailure,
  recordPassiveAccessCheckSuccess,
  resetPassiveAccessCheckThrottleForTesting,
} from '@/admin-console/passive-access-check';
import { CloudAccountRepo } from '@/modules/cloud-account/persistence/cloudHandler';
import { OAuthClientRegistryService } from '@/modules/cloud-account/services/OAuthClientRegistryService';
import { GoogleAPIService } from '@/modules/cloud-account/services/GoogleAPIService';
import { resetMasterKeyCacheForTesting } from '@/shared/security/encryption';
import { classifyUpstreamFailure } from '@/modules/proxy-gateway/server/upstream-failure';
import { evaluateRetryDecision } from '@/modules/proxy-gateway/server/upstream-retry-decision';
import type { SpeechHandshakeProbeOutcome } from '@/modules/proxy-gateway/server/speech/native-speech-probe';
import type { CloudAccount } from '@/modules/cloud-account/types';

const ban = { error: { code: 403, status: 'PERMISSION_DENIED', message: 'Service has been disabled in this account for violation of terms of service' } };

describe('explicit account access checks (Speech-to-Text handshake + passive live traffic)', () => {
  let dir: string;
  let env: NodeJS.ProcessEnv;
  let fetchMock: ReturnType<typeof vi.fn>;
  let fetchSpeechModels: ReturnType<typeof vi.fn>;
  let probeSpeech: ReturnType<typeof vi.fn>;
  let service: AccountAccessCheckService;
  let account: CloudAccount;

  beforeEach(async () => {
    env = { ...process.env };
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'account-access-check-'));
    process.env.AG_PROXY_DATA_DIR = dir;
    process.env.AG_PROXY_MASTER_KEY = '34'.repeat(32);
    resetMasterKeyCacheForTesting();
    account = {
      id: 'disabled-account',
      name: null,
      avatar_url: null,
      provider: 'google',
      email: 'fixture@example.test',
      status: 'expired',
      status_reason: 'tos_violation',
      is_active: false,
      created_at: 1,
      last_used: 2,
      token: {
        access_token: 'secret-access',
        refresh_token: 'secret-refresh',
        expires_in: 3600,
        expiry_timestamp: Date.now() / 1000 + 3600,
        token_type: 'Bearer',
        project_id: 'private-project',
        oauth_client_key: 'client-a',
      },
      quota: { models: { 'gemini-2.5-flash': { percentage: 0, resetTime: '' } }, is_forbidden: true },
      proxy_url: 'http://account-proxy.test',
    };
    await CloudAccountRepo.addAccount(account);
    vi.spyOn(GoogleAPIService, 'getFetchOptions').mockReturnValue({});
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    fetchSpeechModels = vi.fn().mockResolvedValue(['speech-model-1']);
    probeSpeech = vi.fn();
    service = new AccountAccessCheckService({
      fetchSpeechModels: fetchSpeechModels as any,
      probeSpeech: probeSpeech as any,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    CloudAccountRepo.close();
    resetMasterKeyCacheForTesting();
    resetPassiveAccessCheckThrottleForTesting();
    process.env = env;
    fs.rmSync(dir, { recursive: true, force: true });
    expect(fs.existsSync(dir)).toBe(false);
  });

  function replySpeech(outcome: SpeechHandshakeProbeOutcome) {
    probeSpeech.mockResolvedValueOnce(outcome);
  }

  function replyFetch(status: number, body: unknown) {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));
  }

  it('checks disabled/review accounts via Speech-to-Text handshake and preserves state, quota and timestamps', async () => {
    replySpeech({ kind: 'ready', httpStatus: 200 });
    const result = await service.check(account.id);
    expect(result).toMatchObject({
      outcome: 'working',
      comparison: 'restored',
      previous_reason: 'tos_violation',
      reason: 'speech_handshake_succeeded',
      evidence: { stage: 'speech', model: 'speech-model-1', http_status: 200 },
    });
    expect(await CloudAccountRepo.getAccount(account.id)).toEqual(account);
    expect(result.duration_ms).toEqual(expect.any(Number));
    expect(CloudAccountRepo.getAccessCheck(account.id)?.duration_ms).toBe(result.duration_ms);
    expect(fetchSpeechModels).toHaveBeenCalledWith('secret-access', 'private-project', 'http://account-proxy.test', expect.any(AbortSignal));
    expect(probeSpeech).toHaveBeenCalledWith({
      accessToken: 'secret-access',
      model: 'speech-model-1',
      projectId: undefined,
      upstreamProxyUrl: 'http://account-proxy.test',
      signal: expect.any(AbortSignal),
    });
    expect(JSON.stringify(result)).not.toMatch(/secret-|private-project|fixture@/);
  });

  it('passes x-goog-user-project only when is_gcp_tos is true', async () => {
    await CloudAccountRepo.updateToken(account.id, { ...account.token, is_gcp_tos: true });
    replySpeech({ kind: 'ready', httpStatus: 200 });
    expect(await service.check(account.id)).toMatchObject({ outcome: 'working' });
    expect(probeSpeech).toHaveBeenCalledWith(expect.objectContaining({
      projectId: 'private-project',
    }));
  });

  it('persists bounded last result and prior comparison across database/service restart', async () => {
    replySpeech({ kind: 'tos_violation', httpStatus: 403, grpcStatus: 7, message: 'TOS_VIOLATION' });
    const first = await service.check(account.id);
    expect(first).toMatchObject({ outcome: 'banned', reason: 'tos_violation', comparison: 'same' });
    CloudAccountRepo.close();
    service = new AccountAccessCheckService({
      fetchSpeechModels: fetchSpeechModels as any,
      probeSpeech: probeSpeech as any,
    });
    expect(CloudAccountRepo.getAccessCheck(account.id)).toEqual(first);
    replySpeech({ kind: 'ready', httpStatus: 200 });
    const restored = await service.check(account.id);
    expect(restored).toMatchObject({ comparison: 'restored', previous_checked_at: first.checked_at, previous_reason: 'tos_violation' });
    replySpeech({ kind: 'ready', httpStatus: 200 });
    const same = await service.check(account.id);
    expect(same).toMatchObject({ comparison: 'same', previous_reason: 'speech_handshake_succeeded', previous_checked_at: restored.checked_at });
    await CloudAccountRepo.removeAccount(account.id);
    expect(CloudAccountRepo.getAccessCheck(account.id)).toBeNull();
  });

  it.each<[SpeechHandshakeProbeOutcome, string]>([
    [{ kind: 'grpc_error', httpStatus: 403, grpcStatus: 7, message: 'forbidden' }, 'permission-denied'],
    [{ kind: 'grpc_error', httpStatus: 429, grpcStatus: 8, message: 'resource exhausted' }, 'quota'],
    [{ kind: 'grpc_error', httpStatus: 502, grpcStatus: 14, message: 'unavailable' }, 'speech_grpc_error'],
    [{ kind: 'http_error', httpStatus: 503, message: 'HTTP 503' }, 'speech_http_error'],
    [{ kind: 'invalid_response', httpStatus: 200, message: 'truncated' }, 'invalid_speech_response'],
  ])('keeps non-TOS speech outcome inconclusive rather than declaring ban or working (%j)', async (outcome, reason) => {
    replySpeech(outcome);
    const result = await service.check(account.id);
    expect(result).toMatchObject({ outcome: 'inconclusive', reason, comparison: 'changed' });
    expect(await CloudAccountRepo.getAccount(account.id)).toEqual(account);
  });

  it('falls back to generateContent when OAuth token lacks aicode scope and detects working or tos_violation', async () => {
    process.env.PROXY_INTERNAL_BASE_URLS = 'https://probe.example.test/v1internal';
    replySpeech({ kind: 'scope_required', httpStatus: 403, grpcStatus: 7, message: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' });
    replyFetch(403, ban);
    const bannedResult = await service.check(account.id);
    expect(bannedResult).toMatchObject({
      outcome: 'banned',
      reason: 'tos_violation',
      evidence: { stage: 'generation', model: 'gemini-2.5-flash', http_status: 403, rule_id: 'google.tos.violation' },
    });

    replySpeech({ kind: 'scope_required', httpStatus: 403, grpcStatus: 7, message: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' });
    replyFetch(200, { response: { candidates: [{ content: { parts: [{ text: 'OK' }] } }] } });
    const okResult = await service.check(account.id);
    expect(okResult).toMatchObject({
      outcome: 'working',
      reason: 'generation_succeeded',
      evidence: { stage: 'generation', model: 'gemini-2.5-flash', http_status: 200 },
    });
  });

  it('falls back to generateContent when catalog returns no audioTranscriptionModelIds', async () => {
    process.env.PROXY_INTERNAL_BASE_URLS = 'https://probe.example.test/v1internal';
    fetchSpeechModels.mockResolvedValueOnce([]);
    replyFetch(200, { response: { candidates: [{ content: { parts: [{ text: 'OK' }] } }] } });
    const result = await service.check(account.id);
    expect(result).toMatchObject({
      outcome: 'working',
      reason: 'generation_succeeded',
      evidence: { stage: 'generation', model: 'gemini-2.5-flash', http_status: 200 },
    });
    expect(probeSpeech).not.toHaveBeenCalled();
  });

  it('refreshes expired OAuth and retries once on gRPC UNAUTHENTICATED', async () => {
    const refresh = vi.spyOn(GoogleAPIService, 'refreshAccessToken').mockResolvedValue({ access_token: 'fresh-access', expires_in: 3600, token_type: 'Bearer' });
    vi.spyOn(GoogleAPIService, 'normalizeRefreshedOAuthClientKey').mockReturnValue('client-a');
    replySpeech({ kind: 'unauthenticated', httpStatus: 401, grpcStatus: 16, message: 'UNAUTHENTICATED' });
    replySpeech({ kind: 'ready', httpStatus: 200 });
    const result = await service.check(account.id);
    expect(result).toMatchObject({ outcome: 'working', reason: 'speech_handshake_succeeded' });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(probeSpeech).toHaveBeenCalledTimes(2);
    expect(probeSpeech.mock.calls[1][0].accessToken).toBe('fresh-access');
  });

  it('classifies VALIDATION_REQUIRED with safe Google URL from Speech-to-Text', async () => {
    replySpeech({
      kind: 'validation_required',
      httpStatus: 403,
      grpcStatus: 7,
      message: 'VALIDATION_REQUIRED',
      validationUrl: 'https://accounts.google.com/signin/continue?sarp=1',
    });
    const result = await service.check(account.id);
    expect(result).toMatchObject({
      outcome: 'inconclusive',
      reason: 'validation_required',
      evidence: {
        stage: 'speech',
        model: 'speech-model-1',
        http_status: 403,
        rule_id: 'google.account.validation-required',
        validation_url: 'https://accounts.google.com/signin/continue?sarp=1',
      },
    });

    const untrusted = classifyUpstreamFailure({
      statusCode: 403,
      headers: {},
      errorText: JSON.stringify({
        error: {
          status: 'PERMISSION_DENIED',
          details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'VALIDATION_REQUIRED', metadata: { validation_url: 'https://evil.example/phish' } }],
        },
      }),
    });
    expect(untrusted.ruleId).toBe('google.account.validation-required');
    expect(untrusted.validationUrl).toBeUndefined();
    expect(evaluateRetryDecision({
      evidence: untrusted,
      attempt: 1,
      maxAttempts: 5,
      downstreamCommitted: false,
      isReplaySafe: true,
      ambiguityProbesUsed: 0,
      projectCorrectionsUsed: 0,
      hasAlternativeAccounts: true,
    })).toEqual({
      action: { kind: 'migrate-account', reason: 'permission-denied' },
      healthEffect: { kind: 'credential-rejected' },
    });
  });

  it('uses the real OAuth registry path to classify invalid_grant safely', async () => {
    await CloudAccountRepo.updateToken(account.id, { ...account.token, expiry_timestamp: 0 });
    vi.spyOn(OAuthClientRegistryService, 'getCandidateClients').mockReturnValue([{ key: 'client-a', label: 'Fixture', client_id: 'client-id', client_secret: 'private-secret', is_builtin: false }]);
    replyFetch(400, { error: 'invalid_grant', error_description: 'secret-refresh rejected' });
    const result = await service.check(account.id);
    expect(result).toMatchObject({ outcome: 'inconclusive', reason: 'oauth_revoked', evidence: { stage: 'oauth' } });
    expect(probeSpeech).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toMatch(/private-secret|secret-refresh/);
  });

  it('coalesces concurrent same-account checks and skips fresh live-confirmed active accounts in checkAll', async () => {
    await CloudAccountRepo.addAccount({ ...account, id: 'active-live', email: 'active@example.test', is_active: true, status: 'active', status_reason: undefined });
    recordPassiveAccessCheckSuccess('active-live', 'gemini-4-neon-medium', '/v1internal:streamGenerateContent');
    await vi.waitFor(() => expect(CloudAccountRepo.getAccessCheck('active-live')).toMatchObject({
      outcome: 'working',
      reason: 'live_traffic_succeeded',
      evidence: { stage: 'live_traffic', model: 'gemini-4-neon-medium', http_status: 200 },
    }));

    let release!: (outcome: SpeechHandshakeProbeOutcome) => void;
    probeSpeech.mockImplementationOnce(() => new Promise<SpeechHandshakeProbeOutcome>((resolve) => { release = resolve; }));
    const single = service.check(account.id);
    const duplicate = service.check(account.id);
    const batch = service.checkAll();
    expect(duplicate).toBe(single);
    expect(service.checkAll()).toBe(batch);
    await vi.waitFor(() => expect(probeSpeech).toHaveBeenCalledTimes(1));
    release({ kind: 'ready', httpStatus: 200 });
    const [result, all] = await Promise.all([single, batch]);
    expect(all.results).toHaveLength(2);
    expect(all.results[0]).toEqual(result);
    // Only the disabled account was probed; the active live-confirmed account was skipped.
    expect(probeSpeech).toHaveBeenCalledTimes(1);

    const tosEvidence = classifyUpstreamFailure({ statusCode: 403, headers: {}, errorText: JSON.stringify(ban) });
    recordPassiveAccessCheckFailure('active-live', 'gemini-4-neon-medium', tosEvidence);
    await vi.waitFor(() => expect(CloudAccountRepo.getAccessCheck('active-live')).toMatchObject({
      outcome: 'banned',
      reason: 'tos_violation',
      evidence: { stage: 'live_traffic', http_status: 403, rule_id: 'google.tos.violation' },
    }));
  });

  it('does not persist obsolete result after account replacement', async () => {
    probeSpeech.mockImplementationOnce(async () => {
      await CloudAccountRepo.removeAccount(account.id);
      await CloudAccountRepo.addAccount({ ...account, token: { ...account.token, refresh_token: 'replacement-refresh' } });
      return { kind: 'ready', httpStatus: 200 };
    });
    expect(await service.check(account.id)).toMatchObject({ outcome: 'inconclusive', reason: 'account_changed' });
    expect(CloudAccountRepo.getAccessCheck(account.id)).toBeNull();
  });

  it('extracts >512-char Google validation URLs and verifies generation when verifyGeneration or prior validation_required is set', async () => {
    process.env.PROXY_INTERNAL_BASE_URLS = 'https://probe.example.test/v1internal';
    const longToken = 'x'.repeat(620);
    const longUrl = `https://accounts.google.com/signin/continue?sarp=1&rart=${longToken}`;
    const validationBody = {
      error: {
        code: 403,
        status: 'PERMISSION_DENIED',
        message: 'Verify your account to continue.',
        details: [{
          '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
          reason: 'VALIDATION_REQUIRED',
          metadata: { validation_url: longUrl },
        }],
      },
    };

    replyFetch(403, validationBody);
    const direct = await service.check(account.id, { verifyGeneration: true });
    expect(probeSpeech).not.toHaveBeenCalled();
    expect(direct).toMatchObject({
      outcome: 'inconclusive',
      reason: 'validation_required',
      evidence: {
        stage: 'generation',
        http_status: 403,
        rule_id: 'google.account.validation-required',
        validation_url: longUrl,
      },
    });

    // Even if Speech-to-Text returns ready, a previous validation_required must trigger generation check.
    replySpeech({ kind: 'ready', httpStatus: 200 });
    replyFetch(403, validationBody);
    const rechecked = await service.check(account.id);
    expect(probeSpeech).toHaveBeenCalledTimes(1);
    expect(rechecked).toMatchObject({
      outcome: 'inconclusive',
      reason: 'validation_required',
      comparison: 'same',
      evidence: { stage: 'generation', validation_url: longUrl },
    });
  });
});
