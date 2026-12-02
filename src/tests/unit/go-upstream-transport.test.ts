import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http2 from 'node:http2';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { TLSSocket } from 'node:tls';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GoogleAPIService } from '../../modules/cloud-account/services/GoogleAPIService';
import { AccountLeaseQuotaRefreshPolicy } from '../../modules/proxy-gateway/server/account-lease-quota-refresh-policy';
import type { AccountLeaseTokenData } from '../../modules/proxy-gateway/server/account-lease-token-types';
import { RateLimitTracker } from '../../modules/proxy-gateway/server/rate-limit-tracker';
import { isNativeControlPlaneRequest } from '../../shared/native-operations';
import { normalizedRoute, requestMetadata } from '../../observability/metadata';
import {
  fetchWithGoTransport,
  getGoUpstreamTransportInfo,
  isGoUpstreamTransportReady,
  openUpstreamHttpsRequest,
  resolveGoUpstreamBinaryPath,
  startGoUpstreamTransport,
  stopGoUpstreamTransport,
} from '../../modules/proxy-gateway/server/go-upstream-transport';

const tempDirs: string[] = [];
const h2Servers: http2.Http2SecureServer[] = [];

function createSelfSignedCert(): { dir: string; keyPath: string; certPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agp-go-h2-test-'));
  tempDirs.push(dir);
  const keyPath = path.join(dir, 'key.pem');
  const certPath = path.join(dir, 'cert.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
  ], { stdio: 'ignore' });
  return { dir, keyPath, certPath };
}

afterEach(async () => {
  await stopGoUpstreamTransport();
  vi.restoreAllMocks();
  await Promise.all(h2Servers.splice(0).map((srv) => new Promise<void>((resolve) => srv.close(() => resolve()))));
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Go 1.26 native HTTP/2 upstream transport', () => {
  it('speaks genuine HTTP/2 over TLS 1.3 with per-account connection isolation and forwards trailers', async () => {
    const binaryPath = resolveGoUpstreamBinaryPath();
    expect(binaryPath).not.toBeNull();

    const { dir, keyPath, certPath } = createSelfSignedCert();
    const seen: Array<{
      httpVersion: string;
      tlsProtocol: string | null;
      remotePort: number;
      auth: string;
      userAgent: string;
      leakedInternal: string[];
    }> = [];

    const server = http2.createSecureServer({
      key: fs.readFileSync(keyPath),
      cert: fs.readFileSync(certPath),
      allowHTTP1: false,
    });
    h2Servers.push(server);

    server.on('stream', (stream, headers) => {
      const tlsSocket = stream.session?.socket as TLSSocket | undefined;
      const leaked = Object.keys(headers).filter((k) => k.toLowerCase().startsWith('x-agp-'));
      seen.push({
        httpVersion: '2.0',
        tlsProtocol: tlsSocket?.getProtocol?.() ?? null,
        remotePort: tlsSocket?.remotePort ?? -1,
        auth: String(headers['authorization'] ?? ''),
        userAgent: String(headers['user-agent'] ?? ''),
        leakedInternal: leaked,
      });

      const reqChunks: Buffer[] = [];
      stream.on('data', (c) => reqChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      stream.on('end', () => {
        stream.respond(
          {
            ':status': 200,
            'content-type': 'application/grpc',
            trailer: 'grpc-status, grpc-message',
          },
          { waitForTrailers: true },
        );
        stream.on('wantTrailers', () => {
          stream.sendTrailers({ 'grpc-status': '8', 'grpc-message': 'RESOURCE_EXHAUSTED' });
        });
        stream.write(Buffer.from('part1:'));
        stream.end(Buffer.concat(reqChunks));
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const socketPath = path.join(dir, 'go-transport.sock');

    const started = await startGoUpstreamTransport({
      binaryPath: binaryPath!,
      socketPath,
      allowLoopback: true,
      testCaFile: certPath,
    });
    expect(started).toBe(true);
    expect(isGoUpstreamTransportReady()).toBe(true);
    expect(getGoUpstreamTransportInfo().goVersion).toMatch(/^go1\./);

    const invoke = (transportKey: string, auth: string, payload: string) =>
      new Promise<{ status: number; body: string; trailers: NodeJS.Dict<string> }>((resolve, reject) => {
        const bodyBuf = Buffer.from(payload);
        const req = openUpstreamHttpsRequest(
          {
            hostname: '127.0.0.1',
            port,
            path: '/v1internal:streamGenerateContent?alt=sse',
            method: 'POST',
            transportKey,
            headers: {
              authorization: auth,
              'user-agent': 'antigravity/hub/2.37.0 (aidev_client; os_type=linux; arch=amd64)',
              'content-type': 'application/json',
              'content-length': String(bodyBuf.length),
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
            res.on('end', () => {
              resolve({
                status: res.statusCode ?? 0,
                body: Buffer.concat(chunks).toString('utf-8'),
                trailers: res.trailers,
              });
            });
            res.on('error', reject);
          },
        );
        req.on('error', reject);
        req.end(bodyBuf);
      });

    const r1 = await invoke('account:alpha', 'Bearer tok-alpha', '{"seq":1}');
    const r2 = await invoke('account:alpha', 'Bearer tok-alpha', '{"seq":2}');
    const r3 = await invoke('account:beta', 'Bearer tok-beta', '{"seq":3}');

    expect(r1.status).toBe(200);
    expect(r1.body).toBe('part1:{"seq":1}');
    expect(r1.trailers['grpc-status']).toBe('8');
    expect(r1.trailers['grpc-message']).toBe('RESOURCE_EXHAUSTED');
    expect(r2.body).toBe('part1:{"seq":2}');
    expect(r3.body).toBe('part1:{"seq":3}');

    expect(seen).toHaveLength(3);
    expect(seen.every((s) => s.httpVersion === '2.0' && s.tlsProtocol === 'TLSv1.3')).toBe(true);
    expect(seen.every((s) => s.leakedInternal.length === 0)).toBe(true);
    expect(seen[0].userAgent).toBe('antigravity/hub/2.37.0 (aidev_client; os_type=linux; arch=amd64)');
    // Same account reuses its dedicated H2 socket; different account uses a separate socket.
    expect(seen[0].remotePort).toBe(seen[1].remotePort);
    expect(seen[0].remotePort).not.toBe(seen[2].remotePort);

    // fetchWithGoTransport also routes through the same isolated Go HTTP/2 transport.
    const fetchResp = await fetchWithGoTransport(`https://127.0.0.1:${port}/v1internal:retrieveUserQuotaSummary`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer tok-alpha',
        'User-Agent': 'antigravity/hub/2.37.0 (aidev_client; os_type=linux; arch=amd64)',
        'Content-Type': 'application/json',
      },
      body: '{"project":"p1"}',
      transportKey: 'account:alpha',
    });
    expect(fetchResp.status).toBe(200);
    expect(await fetchResp.text()).toBe('part1:{"project":"p1"}');
    expect(seen[3].remotePort).toBe(seen[0].remotePort);

    // fetchWithGoTransport also routes URLSearchParams (OAuth form-urlencoded) through Go HTTP/2.
    const oauthResp = await fetchWithGoTransport(`https://127.0.0.1:${port}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: 'Bearer tok-alpha' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: 'ref-1' }),
      transportKey: 'account:alpha',
    });
    expect(oauthResp.status).toBe(200);
    expect(await oauthResp.text()).toBe('part1:grant_type=refresh_token&refresh_token=ref-1');

    await stopGoUpstreamTransport();
    expect(isGoUpstreamTransportReady()).toBe(false);
    expect(fs.existsSync(socketPath)).toBe(false);
  });

  it('uses daily-cloudcode-pa first and avoids duplicate loadCodeAssist when credits come from project context', async () => {
    const calledUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        calledUrls.push(String(url));
        if (url.includes(':loadCodeAssist')) {
          return Promise.resolve({
            ok: true,
            json: vi.fn().mockResolvedValue({
              cloudaicompanionProject: 'proj-daily',
              paidTier: { id: 'pro', availableCredits: [{ creditType: 'AI', creditAmount: '42' }] },
            }),
          });
        }
        if (url.includes(':fetchAvailableModels')) {
          return Promise.resolve({
            ok: true,
            json: vi.fn().mockResolvedValue({ models: { 'gemini-4-neon-high': { quotaInfo: { remainingFraction: 0.8 } } } }),
          });
        }
        if (url.includes(':retrieveUserQuotaSummary')) {
          return Promise.resolve({
            ok: true,
            json: vi.fn().mockResolvedValue({ groups: [] }),
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      }),
    );

    const quota = await GoogleAPIService.fetchQuota('tok-1', undefined, 'acc-1');
    expect(quota.ai_credits).toEqual({ credits: 42, expiryDate: '' });
    expect(calledUrls).toEqual([
      'https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist',
      'https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels',
      'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary',
    ]);
  });

  it('keeps telemetry RPCs and /v1internal REST paths on client control-plane without rotating to pool accounts', () => {
    for (const restPath of [
      '/v1internal/agentPlugins',
      '/v1internal/buildWithGooglePlugins',
      '/v1internal/cascadeNuxes',
      '/v1internal/webDocsOptions',
    ]) {
      expect(isNativeControlPlaneRequest('GET', restPath)).toBe(true);
      expect(isNativeControlPlaneRequest('POST', `${restPath}?foo=bar`)).toBe(true);
      expect(normalizedRoute(restPath)).toBe(restPath);
      expect(requestMetadata(restPath, 'connect', null)).toEqual({
        request_kind: 'service',
        authorization_source: 'client',
      });
    }
    for (const rpc of [
      '/v1internal:recordClientEvent',
      '/v1internal:recordTrajectoryAnalytics',
      '/v1internal:recordCodeAssistMetrics',
      '/v1internal:pollSignalingMessages',
      '/v1internal:checkUrlDenylist',
      '/v1internal:connectInstanceV2',
    ]) {
      expect(isNativeControlPlaneRequest('POST', rpc)).toBe(true);
    }
    expect(isNativeControlPlaneRequest('GET', '/')).toBe(true);
    expect(isNativeControlPlaneRequest('POST', '/')).toBe(false);
    expect(isNativeControlPlaneRequest('POST', '/v1internal:streamGenerateContent')).toBe(false);
    expect(isNativeControlPlaneRequest('POST', '/v1internal:unknown')).toBe(false);
  });

  it('passively updates matching pool account quota from native IDE responses and skips redundant background poll', async () => {
    const tokenA: AccountLeaseTokenData = {
      account_id: 'acc-a',
      email: 'a@example.invalid',
      access_token: 'tok-live-a',
      refresh_token: 'ref-a',
      token_type: 'Bearer',
      expires_in: 3600,
      expiry_timestamp: Math.floor(Date.now() / 1000) + 3600,
      model_quotas: {},
      model_limits: {},
      model_reset_times: {},
      model_forwarding_rules: {},
    };
    const tokens = new Map<string, AccountLeaseTokenData>([['acc-a', tokenA]]);
    const fetchQuota = vi.fn().mockResolvedValue({ models: {}, last_updated: Date.now() });
    const policy = new AccountLeaseQuotaRefreshPolicy({
      accountStore: { updateQuotaIfCurrent: () => true } as never,
      upstream: { fetchQuota } as never,
      getTokenCache: () => tokens,
      hydrateTokenIfNeeded: vi.fn().mockResolvedValue(true),
      hydrateTokenAfterAuthFailure: vi.fn().mockResolvedValue(false),
      getRateLimitTracker: () => new RateLimitTracker(),
      suspendAccount: vi.fn().mockResolvedValue(undefined),
      logger: { log: vi.fn(), warn: vi.fn() },
    });

    const nowMs = Date.now();
    const updated = policy.observePassiveQuota(
      'fetchAvailableModels',
      { models: { 'gemini-4-neon-high': { quotaInfo: { remainingFraction: 0.77, resetTime: '2026-12-03T00:00:00Z' } } } },
      'Bearer tok-live-a',
      nowMs,
    );
    expect(updated).toBe(true);
    expect(tokenA.model_quotas['gemini-4-neon-high']).toBe(77);
    expect(tokenA.last_successful_quota_refresh_at).toBe(nowMs);

    const bg = await policy.refreshQuotaCatalog({ force: false, nowMs: nowMs + 60_000 });
    expect(bg.skipped).toBe(1);
    expect(fetchQuota).not.toHaveBeenCalled();
  });
});
