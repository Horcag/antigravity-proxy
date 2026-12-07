import { Readable, Writable } from 'node:stream';
import { brotliCompressSync, brotliDecompressSync, deflateSync, gunzipSync, gzipSync, inflateSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProxyConfigSchema } from '../../modules/config/types';
import { effectiveProxyConfig } from '../../modules/config/ipc/proxy-config-update';
import { AccountLeaseQuotaRefreshPolicy } from '../../modules/proxy-gateway/server/account-lease-quota-refresh-policy';
import type { AccountLeaseTokenData } from '../../modules/proxy-gateway/server/account-lease-token-types';
import { CloudCodeFailoverGateway } from '../../modules/proxy-gateway/server/cloudcode-failover-gateway';
import { composeAttemptRequest, waitFailoverMigrationDelay } from '../../modules/proxy-gateway/server/cloudcode-request-adapter';
import { RateLimitTracker } from '../../modules/proxy-gateway/server/rate-limit-tracker';
import { setServerConfig } from '../../server/server-config';

const targetHost = 'daily-cloudcode-pa.googleapis.com';
const generationPath = '/v1internal:streamGenerateContent';

const encodings = [
  ['identity', (b: Buffer) => b, (b: Buffer) => b],
  ['gzip', gzipSync, gunzipSync],
  ['deflate', deflateSync, inflateSync],
  ['br', brotliCompressSync, brotliDecompressSync],
] as const;

afterEach(() => {
  setServerConfig(null);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('native rotation hardening', () => {
  it.each(encodings)('aligns project and x-goog-user-project losslessly for %s when enabled', (encoding, compress, decompress) => {
    const rawJson = '{"project":"caller-proj","request":{"project":"caller-proj","n":9007199254740993123}}';
    const rawBody = compress(Buffer.from(rawJson));
    const result = composeAttemptRequest({
      rawBody,
      reqHeaders: {
        ':authority': targetHost,
        'content-type': 'application/json',
        'content-encoding': encoding,
        'content-length': String(rawBody.length),
        authorization: 'Bearer caller',
        'x-goog-user-project': 'caller-proj',
      },
      targetHost,
      method: 'POST',
      urlPath: generationPath,
      accessToken: 'pool-token-b',
      alignProjectContext: true,
      accountProjectId: 'account-b-proj',
    });

    const decoded = decompress(result.payloadToSend).toString('utf-8');
    expect(decoded).toContain('"project":"account-b-proj"');
    expect(decoded).toContain('9007199254740993123');
    expect(JSON.parse(decoded)).toMatchObject({ project: 'account-b-proj', request: { project: 'account-b-proj' } });
    expect(result.headers['x-goog-user-project']).toBe('account-b-proj');
    expect(result.headers['content-length']).toBe(String(result.payloadToSend.length));
    expect(result.headers['authorization']).toBe('Bearer pool-token-b');
  });

  it('keeps exact body bytes when project alignment is enabled but project is absent or already matches', () => {
    for (const rawJson of ['{"model":"gemini-3-flash"}', '{"project":"account-b-proj","model":"gemini-3-flash"}']) {
      const rawBody = gzipSync(Buffer.from(rawJson));
      const result = composeAttemptRequest({
        rawBody,
        reqHeaders: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
        targetHost,
        method: 'POST',
        urlPath: generationPath,
        accessToken: 'pool-token-b',
        alignProjectContext: true,
        accountProjectId: 'account-b-proj',
      });
      expect(result.payloadToSend).toBe(rawBody);
      expect(result.headers['x-goog-user-project']).toBeUndefined();
    }
  });

  it('aligns project across failover attempts in CloudCodeFailoverGateway when configured', async () => {
    setServerConfig(ProxyConfigSchema.parse({ native_align_project_context: true }));
    const account = (id: string) => ({ id, token: { access_token: `tok-${id}`, project_id: `proj-${id}` } });
    const leases = {
      getNextToken: vi.fn().mockResolvedValueOnce(account('a')).mockResolvedValueOnce(account('b')),
      bindSession: vi.fn(),
      markFromUpstreamError: vi.fn().mockResolvedValue(undefined),
      getAccountCount: vi.fn(() => 2),
    };
    const gateway = new CloudCodeFailoverGateway(leases as never);
    const execute = vi.spyOn(gateway as unknown as { executeUpstreamCall: (...args: unknown[]) => Promise<unknown> }, 'executeUpstreamCall')
      .mockResolvedValueOnce({
        statusCode: 429,
        headers: { 'content-type': 'application/json' },
        bufferedBody: Buffer.from(JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota exhausted' } })),
        bodyStream: Readable.from([]),
      })
      .mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        bodyStream: Readable.from(['{"candidates":[{"content":{"parts":[{"text":"ok"}]}}]}']),
      });

    const rawBody = Buffer.from(JSON.stringify({ model: 'gemini-3-flash', project: 'caller-proj' }));
    const req = Object.assign(Readable.from([rawBody]), {
      complete: true,
      method: 'POST',
      url: generationPath,
      headers: { host: targetHost, 'content-type': 'application/json', 'x-goog-user-project': 'caller-proj' },
    });
    const res = Object.assign(new Writable({ write(_c, _e, done) { done(); } }), {
      headersSent: false,
      writeHead() { this.headersSent = true; },
    });

    await gateway.handleRequest(req as never, res as never);
    expect(execute).toHaveBeenCalledTimes(2);
    expect((execute.mock.calls[0][2] as Record<string, string>)['x-goog-user-project']).toBe('proj-a');
    expect(JSON.parse((execute.mock.calls[0][3] as Buffer).toString('utf-8')).project).toBe('proj-a');
    expect((execute.mock.calls[1][2] as Record<string, string>)['x-goog-user-project']).toBe('proj-b');
    expect(JSON.parse((execute.mock.calls[1][3] as Buffer).toString('utf-8')).project).toBe('proj-b');
  });

  it('parses AG_PROXY_NATIVE_SESSION_PINNING and AG_PROXY_NATIVE_ALIGN_PROJECT_CONTEXT env overrides', () => {
    vi.stubEnv('AG_PROXY_NATIVE_SESSION_PINNING', 'true');
    vi.stubEnv('AG_PROXY_NATIVE_ALIGN_PROJECT_CONTEXT', '1');
    const cfg = effectiveProxyConfig({});
    expect(cfg.native_session_pinning).toBe(true);
    expect(cfg.native_align_project_context).toBe(true);
  });

  it('aborts waitFailoverMigrationDelay immediately when AbortSignal fires or deadline is tight', async () => {
    const controller = new AbortController();
    const start = Date.now();
    const pending = waitFailoverMigrationDelay(10_000, controller.signal, 5_000);
    controller.abort();
    await pending;
    expect(Date.now() - start).toBeLessThan(200);

    const tightStart = Date.now();
    await waitFailoverMigrationDelay(500, undefined, 5_000);
    expect(Date.now() - tightStart).toBeLessThan(200);
  });

  it('staggers background quota catalog refreshes while keeping forced refreshes immediate', async () => {
    const makeToken = (id: string): AccountLeaseTokenData => ({
      account_id: id,
      email: `${id}@example.invalid`,
      access_token: `tok-${id}`,
      refresh_token: `ref-${id}`,
      token_type: 'Bearer',
      expires_in: 3600,
      expiry_timestamp: Math.floor(Date.now() / 1000) + 3600,
      model_quotas: {},
      model_limits: {},
      model_reset_times: {},
      model_forwarding_rules: {},
    });
    const tokens = new Map<string, AccountLeaseTokenData>([['a', makeToken('a')], ['b', makeToken('b')], ['c', makeToken('c')]]);
    const staggerSpy = vi.fn(() => 5);
    const policy = new AccountLeaseQuotaRefreshPolicy({
      accountStore: { updateQuotaIfCurrent: () => true } as never,
      upstream: { fetchQuota: vi.fn().mockResolvedValue({ models: {}, last_updated: Date.now() }) } as never,
      getTokenCache: () => tokens,
      hydrateTokenIfNeeded: vi.fn().mockResolvedValue(true),
      hydrateTokenAfterAuthFailure: vi.fn().mockResolvedValue(false),
      getRateLimitTracker: () => new RateLimitTracker(),
      suspendAccount: vi.fn().mockResolvedValue(undefined),
      logger: { log: vi.fn(), warn: vi.fn() },
      backgroundStaggerDelayMs: staggerSpy,
    });

    const bg = await policy.refreshQuotaCatalog({ force: false });
    expect(bg.refreshed).toBe(3);
    expect(staggerSpy).toHaveBeenCalledTimes(2);

    staggerSpy.mockClear();
    const forced = await policy.refreshQuotaCatalog({ force: true, nowMs: Date.now() + 120_000 });
    expect(forced.refreshed).toBe(3);
    expect(staggerSpy).not.toHaveBeenCalled();
  });
});
