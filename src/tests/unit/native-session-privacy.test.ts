import { mkdtempSync, rmSync } from 'node:fs';
import type { ClientRequest, IncomingMessage, ServerResponse } from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CloudAccountRepo } from '../../modules/cloud-account/persistence/cloudHandler';
import type { CloudAccount } from '../../modules/cloud-account/types';
import { ProxyConfigSchema } from '../../modules/config/types';
import type { AccountLeaseService, GetNextTokenOptions } from '../../modules/proxy-gateway/server/account-lease.service';
import { CloudCodeFailoverGateway } from '../../modules/proxy-gateway/server/cloudcode-failover-gateway';
import { setServerConfig } from '../../server/server-config';
import { resetMasterKeyCacheForTesting } from '../../shared/security/encryption';

const host = 'daily-cloudcode-pa.googleapis.com';
const sessionId = 'privacy-test-conversation';
const sessionKey = `session:${sessionId}`;
const generationPath = '/v1internal:streamGenerateContent';
const clientAuth = 'Bearer fake-client-login';

function account(id: string): CloudAccount {
  const now = Math.floor(Date.now() / 1000);
  return {
    id, provider: 'google', email: `${id}@example.invalid`, created_at: now, last_used: now,
    token: {
      access_token: `fake-pool-${id}`, refresh_token: `fake-refresh-${id}`,
      expires_in: 3600, expiry_timestamp: now + 3600, token_type: 'Bearer',
    },
  };
}

const accountA = account('a');
const accountB = account('b');
const poolAuth = (value: CloudAccount) => `Bearer ${value.token.access_token}`;
const prompt = (text: string) => ({
  model: 'gemini-2.5-pro', request: { contents: [{ role: 'user', parts: [{ text }] }] },
});

function attemptLease(selected: CloudAccount) {
  return { account: selected, generation: 1, releaseReservation: vi.fn() };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function createGateway(preferred = accountA, available = [accountA, accountB]) {
  const acquireAttemptLease = vi.fn(async (options?: GetNextTokenOptions) => {
    const eligible = available.filter(({ id }) => !options?.excludeAccountIds?.includes(id));
    const selected = options?.requiredAccountId
      ? eligible.find(({ id }) => id === options.requiredAccountId)
      : eligible.find(({ id }) => id === preferred.id) ?? eligible[0];
    return selected ? attemptLease(selected) : null;
  });
  const leases = {
    acquireAttemptLease,
    getAccountCount: vi.fn(() => available.length),
    markFromUpstreamError: vi.fn(async () => {}),
  };
  return { gateway: new CloudCodeFailoverGateway(leases as unknown as AccountLeaseService), acquireAttemptLease };
}

async function request(
  gateway: CloudCodeFailoverGateway,
  { id, path = generationPath, body = { model: 'gemini-2.5-pro' } }: {
    id?: string; path?: string; body?: object;
  } = {},
) {
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
    method: 'POST', url: path, complete: true,
    headers: {
      host, 'content-type': 'application/json', authorization: clientAuth,
      ...(id === undefined ? {} : { 'x-session-id': id }),
    },
  });
  const res = Object.assign(new Writable({ write(_chunk, _encoding, done) { done(); } }), {
    statusCode: 0,
    headersSent: false,
    writeHead(statusCode: number) { this.statusCode = statusCode; this.headersSent = true; },
  });
  await gateway.handleRequest(req as unknown as IncomingMessage, res as unknown as ServerResponse);
  expect(res.writableEnded).toBe(true);
  return res.statusCode;
}

function mockUpstream(outcome: number | Error = 200, atDispatch?: () => void) {
  return vi.spyOn(https, 'request').mockImplementation(((
    options: https.RequestOptions, respond: (response: IncomingMessage) => void,
  ) => {
    expect(options.hostname).toBe(host);
    atDispatch?.();
    const upstream = new Writable({ autoDestroy: false, write(_chunk, _encoding, done) { done(); } });
    upstream.once('finish', () => {
      if (outcome instanceof Error) {
        upstream.destroy(outcome);
        return;
      }
      const body = outcome >= 400
        ? { error: { code: outcome, message: outcome === 429 ? 'Quota exhausted' : 'Service unavailable' } }
        : { candidates: [{ content: { parts: [{ text: 'fake reply' }] } }] };
      const response = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
        statusCode: outcome, headers: { 'content-type': 'application/json' }, complete: true,
      });
      respond(response as unknown as IncomingMessage);
    });
    return upstream as unknown as ClientRequest;
  }) as typeof https.request);
}

describe('native session privacy in strict mode', () => {
  let dataDir: string;

  beforeEach(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'agp-native-session-privacy-'));
    vi.stubEnv('AG_PROXY_DATA_DIR', dataDir);
    vi.stubEnv('AG_PROXY_MASTER_KEY', '4a'.repeat(32));
    resetMasterKeyCacheForTesting();
    setServerConfig(ProxyConfigSchema.parse({ native_session_pinning: true, request_timeout: 2 }));
    await CloudAccountRepo.addAccount(accountA);
    await CloudAccountRepo.addAccount(accountB);
  });

  afterEach(() => {
    CloudAccountRepo.close();
    resetMasterKeyCacheForTesting();
    setServerConfig(null);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it.each([
    ['missing ID', {}],
    ['missing ID on unary generation', { path: '/v1internal:generateContent' }],
    ['blank ID', { id: '   ' }],
    ['prompt-prefix hint', { body: prompt('A repeatable first prompt') }],
    ['explicit hint key', { id: 'hint:prefix:0123456789abcdef' }],
  ])('rejects generation with %s before leasing or dispatching', async (_, input) => {
    const upstream = mockUpstream();
    const { gateway, acquireAttemptLease } = createGateway();

    const status = await request(gateway, input);

    expect(status).toBeGreaterThanOrEqual(400);
    expect(status).toBeLessThan(500);
    expect(acquireAttemptLease).not.toHaveBeenCalled();
    expect(upstream).not.toHaveBeenCalled();
  });

  it.each([
    ['quota failure', 429],
    ['transient failure', 503],
    ['transport failure', Object.assign(new Error('fake connection reset'), { code: 'ECONNRESET' })],
  ])('persists the pin before dispatch and emits one attempt on %s', async (_, outcome) => {
    const pinsAtDispatch: Array<string | undefined> = [];
    const upstream = mockUpstream(outcome, () => pinsAtDispatch.push(CloudAccountRepo.nativeSessionAccount(sessionKey)));
    const { gateway } = createGateway();

    expect(await request(gateway, { id: sessionId })).toBeGreaterThanOrEqual(400);

    expect(upstream).toHaveBeenCalledTimes(1);
    expect(pinsAtDispatch).toEqual([accountA.id]);
    CloudAccountRepo.close();
    expect(CloudAccountRepo.nativeSessionAccount(sessionKey)).toBe(accountA.id);
  });

  it('retains the same pool identity across a gateway and SQLite reopen', async () => {
    const upstream = mockUpstream();
    expect(await request(createGateway(accountA).gateway, { id: sessionId, body: prompt('First turn') })).toBe(200);
    CloudAccountRepo.close();

    const { gateway } = createGateway(accountB);
    const nextTurn = { ...prompt('Different turn'), metadata: { conversationId: sessionId } };
    expect(await request(gateway, { body: nextTurn })).toBe(200);

    expect(upstream.mock.calls.map(([options]) => (options as https.RequestOptions).headers)).toEqual([
      expect.objectContaining({ authorization: poolAuth(accountA) }),
      expect.objectContaining({ authorization: poolAuth(accountA) }),
    ]);
  });

  it('rejects a pinned session when its account is unavailable and another account is ready', async () => {
    const upstream = mockUpstream();
    expect(await request(createGateway().gateway, { id: sessionId })).toBe(200);
    upstream.mockClear();

    const { gateway } = createGateway(accountB, [accountB]);
    expect(await request(gateway, { id: sessionId })).toBeGreaterThanOrEqual(400);

    expect(upstream).not.toHaveBeenCalled();
    expect(CloudAccountRepo.nativeSessionAccount(sessionKey)).toBe(accountA.id);
  });

  it('accepts a refreshed token but rejects a different identity reusing the pinned account ID', async () => {
    const upstream = mockUpstream();
    expect(await request(createGateway().gateway, { id: sessionId })).toBe(200);
    const renewed = { ...accountA, token: { ...accountA.token, access_token: 'fake-renewed-a' } };
    expect(await request(createGateway(renewed, [renewed]).gateway, { id: sessionId })).toBe(200);
    expect((upstream.mock.calls[1][0] as https.RequestOptions).headers).toMatchObject({ authorization: poolAuth(renewed) });
    const reassigned = { ...accountB, id: accountA.id };
    expect(await request(createGateway(reassigned, [reassigned]).gateway, { id: sessionId })).toBe(503);
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it('fences a concurrent first lease that resolves after another account claims the session', async () => {
    const upstream = mockUpstream();
    const first = createGateway(accountA);
    const second = createGateway(accountB);
    const enteredSelection = deferred<void>();
    const pendingLease = deferred<ReturnType<typeof attemptLease>>();
    first.acquireAttemptLease.mockImplementationOnce(() => {
      enteredSelection.resolve();
      return pendingLease.promise;
    });

    const firstTurn = request(first.gateway, { id: sessionId, body: prompt('First contender') });
    try {
      const firstProgress = await Promise.race([enteredSelection.promise.then(() => 'selecting'), firstTurn]);
      expect(firstProgress).toBe('selecting');
      expect(await request(second.gateway, { id: sessionId, body: prompt('Second contender') })).toBe(200);
      expect(upstream).toHaveBeenCalledTimes(1);
    } finally {
      pendingLease.resolve(attemptLease(accountA));
      await firstTurn;
    }

    expect(await firstTurn).toBe(503);
    expect(upstream).toHaveBeenCalledTimes(1);
    for (const [options] of upstream.mock.calls) {
      expect((options as https.RequestOptions).headers).toMatchObject({ authorization: poolAuth(accountB) });
    }
    expect(CloudAccountRepo.nativeSessionAccount(sessionKey)).toBe(accountB.id);
  });

  it('keeps login and control requests on caller auth with strict mode enabled', async () => {
    const upstream = mockUpstream();
    const { gateway, acquireAttemptLease } = createGateway();
    expect(await request(gateway, { id: sessionId })).toBe(200);
    acquireAttemptLease.mockClear();
    upstream.mockClear();

    expect(await request(gateway, { path: '/v1internal:loadCodeAssist' })).toBe(200);
    expect(await request(gateway, { path: '/v1internal:fetchUserInfo', id: sessionId })).toBe(200);

    expect(acquireAttemptLease).not.toHaveBeenCalled();
    expect(upstream.mock.calls.map(([options]) => options)).toEqual([
      expect.objectContaining({ path: '/v1internal:loadCodeAssist', headers: expect.objectContaining({ authorization: clientAuth }) }),
      expect.objectContaining({ path: '/v1internal:fetchUserInfo', headers: expect.objectContaining({ authorization: clientAuth }) }),
    ]);
    expect(CloudAccountRepo.nativeSessionAccount(sessionKey)).toBe(accountA.id);
  });
});
