import 'reflect-metadata';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConsoleAccountsService } from '@/admin-console/console-accounts.service';
import { ConsoleConfigService } from '@/admin-console/console-config.service';
import { ConsoleController } from '@/admin-console/console.controller';
import { ConsoleOAuthService } from '@/admin-console/console-oauth.service';
import { ConsoleGuard, ConsoleSessionController, ConsoleSessionService } from '@/admin-console/session.service';
import { AdminService } from '@/admin/admin.service';
import { CloudAccountRepo } from '@/modules/cloud-account/persistence/cloudHandler';
import type { CloudAccount } from '@/modules/cloud-account/types';
import { ConfigManager } from '@/modules/config/ipc/manager';
import { DEFAULT_PROXY_CONFIG } from '@/modules/config/types';
import { AccountLeaseService } from '@/modules/proxy-gateway/server/account-lease.service';
import { getServerConfig, setServerConfig } from '@/server/server-config';
import { resetMasterKeyCacheForTesting } from '@/shared/security/encryption';

function makeAccount(id: string, email: string, status: CloudAccount['status'] = 'active'): CloudAccount {
  const now = Math.floor(Date.now() / 1000);
  return {
    id,
    provider: 'google',
    email,
    name: email.split('@')[0],
    status,
    is_active: status === 'active',
    created_at: now,
    last_used: now,
    token: {
      access_token: `access-${id}`,
      refresh_token: `refresh-${id}`,
      expires_in: 3600,
      expiry_timestamp: now + 3600,
      token_type: 'Bearer',
      email,
      project_id: `proj-${id}`,
    },
  };
}

describe('console account pinning and session repinning', () => {
  let app: NestFastifyApplication;
  let fastify: FastifyInstance;
  let leases: AccountLeaseService;
  let dir: string;
  let originalEnv: Record<string, string | undefined>;
  let originalConfig: ReturnType<typeof getServerConfig>;
  const origin = 'http://localhost:8317';
  const headers = { host: 'localhost:8317', origin };

  beforeEach(async () => {
    originalConfig = getServerConfig();
    originalEnv = {
      AG_PROXY_DATA_DIR: process.env.AG_PROXY_DATA_DIR,
      AG_PROXY_MASTER_KEY: process.env.AG_PROXY_MASTER_KEY,
    };
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'console-pin-test-'));
    process.env.AG_PROXY_DATA_DIR = dir;
    process.env.AG_PROXY_MASTER_KEY = '34'.repeat(32);
    resetMasterKeyCacheForTesting();
    setServerConfig({
      ...DEFAULT_PROXY_CONFIG,
      port: 8317,
      api_key: 'proxy-key',
      admin_api_key: 'admin-key',
      native_session_pinning: false,
    });
    await ConfigManager.saveConfig({ proxy: getServerConfig()! });
    await CloudAccountRepo.addAccount(makeAccount('acc-a', 'alpha@example.test'));
    await CloudAccountRepo.addAccount(makeAccount('acc-b', 'beta@example.test'));
    await CloudAccountRepo.addAccount(makeAccount('acc-disabled', 'disabled@example.test', 'expired'));

    leases = new AccountLeaseService();
    await leases.loadAccounts();

    @Module({
      controllers: [ConsoleSessionController, ConsoleController],
      providers: [
        ConsoleSessionService,
        ConsoleGuard,
        ConsoleAccountsService,
        ConsoleConfigService,
        ConsoleOAuthService,
        AdminService,
        { provide: AccountLeaseService, useValue: leases },
      ],
    })
    class TestPinModule {}

    app = await NestFactory.create<NestFastifyApplication>(TestPinModule, new FastifyAdapter(), { logger: false });
    await app.init();
    fastify = app.getHttpAdapter().getInstance() as unknown as FastifyInstance;
  });

  afterEach(async () => {
    await app?.close();
    CloudAccountRepo.close();
    resetMasterKeyCacheForTesting();
    setServerConfig(originalConfig);
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function login() {
    const response = await fastify.inject({
      method: 'POST',
      url: '/admin/session',
      headers,
      payload: { key: 'admin-key', remember: true },
    });
    expect(response.statusCode).toBe(201);
    return {
      ...headers,
      cookie: String(response.headers['set-cookie']).split(';')[0],
      'x-csrf-token': response.json().csrfToken as string,
    };
  }

  it('pins an account, repins active in-memory and native sessions, and routes next turns to it', async () => {
    const auth = await login();
    const accountA = (await CloudAccountRepo.getAccount('acc-a'))!;
    expect(leases.bindSession('session:conv-1', 'acc-a')).toBe(true);
    expect(CloudAccountRepo.claimNativeSession('session:conv-1', accountA)).toBe(true);
    const incarnationBefore = leases.getTableIncarnation();

    expect((await fastify.inject({ url: '/admin/console/accounts/preferred', headers })).statusCode).toBe(401);
    expect((await fastify.inject({
      method: 'PUT',
      url: '/admin/console/accounts/preferred',
      headers: { ...auth, 'x-csrf-token': '' },
      payload: { account_id: 'acc-b' },
    })).statusCode).toBe(403);

    expect((await fastify.inject({
      method: 'PUT',
      url: '/admin/console/accounts/preferred',
      headers: auth,
      payload: { account_id: 'missing' },
    })).statusCode).toBe(404);

    expect((await fastify.inject({
      method: 'PUT',
      url: '/admin/console/accounts/preferred',
      headers: auth,
      payload: { account_id: 'acc-disabled' },
    })).statusCode).toBe(409);

    const pinned = await fastify.inject({
      method: 'PUT',
      url: '/admin/console/accounts/preferred',
      headers: auth,
      payload: { account_id: 'acc-b', repin_sessions: true },
    });
    expect(pinned.statusCode).toBe(200);
    expect(pinned.json()).toMatchObject({
      preferred_account_id: 'acc-b',
      repinned_sessions: 1,
      repinned_native_sessions: 1,
    });
    expect(leases.getTableIncarnation()).toBeGreaterThan(incarnationBefore);
    expect(CloudAccountRepo.nativeSessionAccount('session:conv-1')).toBe('acc-b');

    const leasedExisting = await leases.acquireAttemptLease({ sessionKey: 'session:conv-1' });
    expect(leasedExisting?.account.id).toBe('acc-b');
    leasedExisting?.releaseReservation();

    const leasedNew = await leases.acquireAttemptLease({ sessionKey: 'session:conv-new' });
    expect(leasedNew?.account.id).toBe('acc-b');
    leasedNew?.releaseReservation();

    const accountsList = await fastify.inject({ url: '/admin/console/accounts', headers: auth });
    expect(accountsList.statusCode).toBe(200);
    const rows = accountsList.json() as Array<Record<string, unknown>>;
    expect(rows.find((row) => row.id === 'acc-b')).toMatchObject({
      is_preferred: true,
      active_sessions: 1,
      native_pinned_sessions: 1,
    });
    expect(rows.find((row) => row.id === 'acc-a')).toMatchObject({
      is_preferred: false,
      active_sessions: 0,
      native_pinned_sessions: 0,
    });

    const preferredState = await fastify.inject({ url: '/admin/console/accounts/preferred', headers: auth });
    expect(preferredState.statusCode).toBe(200);
    expect(preferredState.json()).toMatchObject({
      preferred_account_id: 'acc-b',
      total_active_sessions: 1,
      total_native_pinned_sessions: 1,
    });

    const cleared = await fastify.inject({ method: 'DELETE', url: '/admin/console/accounts/preferred', headers: auth });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json()).toEqual({ preferred_account_id: null, account: null });
    expect(ConfigManager.loadConfig().proxy.preferred_account_id).toBe('');
  });

  it('repins a single session without disturbing other sessions or disabled-account guards', async () => {
    const auth = await login();
    expect(leases.bindSession('session:s1', 'acc-a')).toBe(true);
    expect(leases.bindSession('session:s2', 'acc-a')).toBe(true);

    expect((await fastify.inject({
      method: 'POST',
      url: '/admin/console/accounts/sessions/repin',
      headers: auth,
      payload: { session_key: 'hint:non-verified', account_id: 'acc-b' },
    })).statusCode).toBe(400);

    expect((await fastify.inject({
      method: 'POST',
      url: '/admin/console/accounts/sessions/repin',
      headers: auth,
      payload: { session_key: 'session:s1', account_id: 'acc-disabled' },
    })).statusCode).toBe(409);

    const moved = await fastify.inject({
      method: 'POST',
      url: '/admin/console/accounts/sessions/repin',
      headers: auth,
      payload: { session_key: 'session:s1', account_id: 'acc-b' },
    });
    expect(moved.statusCode).toBe(201);
    expect(moved.json()).toMatchObject({
      repinned: true,
      session_key: 'session:s1',
      account_id: 'acc-b',
    });

    expect(leases.getSessionBinding('session:s1')?.accountId).toBe('acc-b');
    expect(leases.getSessionBinding('session:s2')?.accountId).toBe('acc-a');
  });
});
