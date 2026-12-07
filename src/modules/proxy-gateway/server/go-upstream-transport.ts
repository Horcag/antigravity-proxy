import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { logger } from '../../../shared/logging/logger';
import { getDataDir } from '../../../shared/paths';
import { getServerConfig } from '../../../server/server-config';

export interface UpstreamHttpsRequestOptions {
  hostname: string;
  port?: number;
  path: string;
  method: string;
  headers: Record<string, string | string[] | undefined>;
  timeout?: number;
  transportKey?: string;
  upstreamProxy?: string;
  scheme?: 'https' | 'http';
}

export interface StartGoTransportOptions {
  binaryPath?: string;
  socketPath?: string;
  allowLoopback?: boolean;
  testCaFile?: string;
  startupTimeoutMs?: number;
}

interface ActiveGoTransport {
  child: ChildProcess;
  socketPath: string;
  token: string;
  allowLoopback: boolean;
  goVersion?: string;
  stopping: boolean;
}

let activeTransport: ActiveGoTransport | null = null;
let pendingStart: Promise<boolean> | null = null;
const transportKeyContext = new AsyncLocalStorage<string>();

export function runWithGoTransportKey<T>(transportKey: string, fn: () => T): T {
  return transportKeyContext.run(transportKey, fn);
}

export function resolveGoUpstreamBinaryPath(): string | null {
  const configured = process.env.AG_PROXY_GO_TRANSPORT_BIN?.trim();
  if (configured) {
    return fs.existsSync(configured) ? configured : null;
  }
  const binaryName = process.platform === 'win32' ? 'go-upstream-transport.exe' : 'go-upstream-transport';
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '../../../bin', binaryName),
    path.resolve(here, '../../../../dist/bin', binaryName),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function chooseSocketPath(explicit?: string): string {
  if (explicit?.trim()) {
    return explicit.trim();
  }
  const suffix = `agp-go-${process.pid}-${crypto.randomBytes(4).toString('hex')}.sock`;
  const dataCandidate = path.join(getDataDir(), suffix);
  // Linux AF_UNIX sun_path limit is 108 bytes.
  if (Buffer.byteLength(dataCandidate) <= 96 && fs.existsSync(getDataDir())) {
    return dataCandidate;
  }
  return path.join(os.tmpdir(), suffix);
}

function probeHealth(socketPath: string, token: string): Promise<{ ok: boolean; goVersion?: string }> {
  return new Promise((resolve) => {
    const req = http.request(
      {
        socketPath,
        path: '/healthz',
        method: 'GET',
        headers: { 'x-agp-transport-token': token },
        timeout: 500,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => {
          if (res.statusCode !== 200) {
            resolve({ ok: false });
            return;
          }
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as {
              ok?: boolean;
              goVersion?: string;
            };
            resolve({ ok: parsed.ok === true, goVersion: parsed.goVersion });
          } catch {
            resolve({ ok: false });
          }
        });
      },
    );
    req.on('error', () => resolve({ ok: false }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false });
    });
    req.end();
  });
}

async function waitForReady(
  state: ActiveGoTransport,
  timeoutMs: number,
): Promise<{ ok: boolean; goVersion?: string }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (state.stopping || state.child.exitCode !== null) {
      return { ok: false };
    }
    const probe = await probeHealth(state.socketPath, state.token);
    if (probe.ok) {
      return probe;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  return { ok: false };
}

export function isGoUpstreamTransportReady(): boolean {
  return activeTransport !== null && !activeTransport.stopping && activeTransport.child.exitCode === null;
}

export function getGoUpstreamTransportInfo(): { ready: boolean; goVersion?: string; socketPath?: string } {
  if (!isGoUpstreamTransportReady() || !activeTransport) {
    return { ready: false };
  }
  return {
    ready: true,
    goVersion: activeTransport.goVersion,
    socketPath: activeTransport.socketPath,
  };
}

export async function startGoUpstreamTransport(options: StartGoTransportOptions = {}): Promise<boolean> {
  if (process.env.AG_PROXY_GO_TRANSPORT === 'false') {
    return false;
  }
  if (isGoUpstreamTransportReady()) {
    return true;
  }
  if (pendingStart) {
    return pendingStart;
  }

  pendingStart = (async () => {
    const binaryPath = options.binaryPath ?? resolveGoUpstreamBinaryPath();
    if (!binaryPath) {
      logger.warn('[GoUpstreamTransport] Native Go transport binary not found; falling back to Node HTTPS transport');
      return false;
    }

    const socketPath = chooseSocketPath(options.socketPath);
    const token = crypto.randomBytes(32).toString('hex');
    const allowLoopback = options.allowLoopback === true;
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      AGP_TRANSPORT_TOKEN: token,
      ...(allowLoopback ? { AGP_TRANSPORT_TEST_ALLOW_LOOPBACK: '1' } : {}),
      ...(options.testCaFile ? { AGP_TRANSPORT_TEST_CA_FILE: options.testCaFile } : {}),
    };

    const child = spawn(binaryPath, ['--socket', socketPath], {
      stdio: ['pipe', 'ignore', 'pipe'],
      env,
      windowsHide: true,
    });
    child.unref?.();

    const state: ActiveGoTransport = {
      child,
      socketPath,
      token,
      allowLoopback,
      stopping: false,
    };
    activeTransport = state;

    child.stderr?.on('data', (chunk: Buffer) => {
      const msg = chunk.toString('utf-8').trim();
      if (msg) {
        logger.warn(`[GoUpstreamTransport] ${msg}`);
      }
    });
    child.once('exit', (code, signal) => {
      if (activeTransport === state) {
        activeTransport = null;
      }
      if (!state.stopping) {
        logger.warn(`[GoUpstreamTransport] Helper exited unexpectedly (code=${code}, signal=${signal}); using fallback transport`);
      }
      try {
        if (fs.existsSync(socketPath)) fs.unlinkSync(socketPath);
      } catch {
        // Ignore cleanup race.
      }
    });

    const ready = await waitForReady(state, options.startupTimeoutMs ?? 3000);
    if (!ready.ok) {
      await stopGoUpstreamTransport();
      logger.warn('[GoUpstreamTransport] Helper failed readiness check; using fallback transport');
      return false;
    }
    state.goVersion = ready.goVersion;
    logger.info(`[GoUpstreamTransport] Native Go HTTP/2 upstream transport active (${ready.goVersion ?? 'go'})`);
    return true;
  })().finally(() => {
    pendingStart = null;
  });

  return pendingStart;
}

export async function stopGoUpstreamTransport(): Promise<void> {
  const state = activeTransport;
  activeTransport = null;
  if (!state) return;
  state.stopping = true;

  await new Promise<void>((resolve) => {
    if (state.child.exitCode !== null) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      try {
        state.child.kill('SIGKILL');
      } catch {
        // Already exited.
      }
      resolve();
    }, 2000);
    timer.unref?.();
    state.child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      state.child.stdin?.end();
      state.child.kill('SIGTERM');
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });

  try {
    if (fs.existsSync(state.socketPath)) fs.unlinkSync(state.socketPath);
  } catch {
    // Ignore cleanup errors.
  }
}

function configuredUpstreamProxy(): string | undefined {
  const cfg = getServerConfig()?.upstream_proxy;
  if (cfg?.enabled && cfg.url?.trim()) {
    return cfg.url.trim();
  }
  return undefined;
}

export function openUpstreamHttpsRequest(
  options: UpstreamHttpsRequestOptions,
  callback: (res: http.IncomingMessage) => void,
): http.ClientRequest {
  const state = activeTransport;
  if (state && !state.stopping && state.child.exitCode === null) {
    const port = options.port ?? 443;
    const targetAuthority = port === 443 ? options.hostname : `${options.hostname}:${port}`;
    const proxyHeaders: Record<string, string | string[]> = {};
    for (const [key, value] of Object.entries(options.headers)) {
      const lower = key.toLowerCase();
      if (lower === 'host' || lower.startsWith('x-agp-') || value === undefined) {
        continue;
      }
      proxyHeaders[lower] = value;
    }
    proxyHeaders['x-agp-transport-token'] = state.token;
    proxyHeaders['x-agp-target-host'] = targetAuthority;
    proxyHeaders['x-agp-target-path'] = options.path;
    proxyHeaders['x-agp-target-method'] = options.method;
    proxyHeaders['x-agp-transport-key'] = options.transportKey || transportKeyContext.getStore() || 'default';
    if (options.scheme && state.allowLoopback) {
      proxyHeaders['x-agp-target-scheme'] = options.scheme;
    }
    const upstreamProxy = options.upstreamProxy ?? configuredUpstreamProxy();
    if (upstreamProxy) {
      proxyHeaders['x-agp-upstream-proxy'] = upstreamProxy;
    }
    return http.request(
      {
        socketPath: state.socketPath,
        path: '/forward',
        method: 'POST',
        headers: proxyHeaders,
        timeout: options.timeout,
      },
      callback,
    );
  }

  return https.request(
    {
      hostname: options.hostname,
      port: options.port ?? 443,
      path: options.path,
      method: options.method,
      headers: options.headers,
      timeout: options.timeout,
    },
    callback,
  );
}

export async function fetchWithGoTransport(
  urlStr: string,
  init: RequestInit & { transportKey?: string; proxyUrl?: string } = {},
): Promise<Response> {
  if (!isGoUpstreamTransportReady()) {
    return fetch(urlStr, init);
  }
  const parsed = new URL(urlStr);
  const method = (init.method ?? 'GET').toUpperCase();
  const headers: Record<string, string | string[]> = {};
  if (init.headers) {
    const h = new Headers(init.headers);
    h.forEach((value, key) => {
      headers[key] = value;
    });
  }
  const bodyBuf =
    typeof init.body === 'string'
      ? Buffer.from(init.body, 'utf-8')
      : init.body instanceof URLSearchParams
        ? Buffer.from(init.body.toString(), 'utf-8')
        : init.body instanceof Uint8Array
          ? Buffer.from(init.body)
          : undefined;
  if (bodyBuf) {
    headers['content-length'] = String(bodyBuf.length);
  }

  return new Promise<Response>((resolve, reject) => {
    const signal = init.signal;
    if (signal?.aborted) {
      reject(signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      return;
    }
    let settled = false;
    const req = openUpstreamHttpsRequest(
      {
        hostname: parsed.hostname,
        port: parsed.port ? Number(parsed.port) : parsed.protocol === 'http:' ? 80 : 443,
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers,
        transportKey: init.transportKey,
        upstreamProxy: init.proxyUrl,
        scheme: parsed.protocol === 'http:' ? 'http' : 'https',
        timeout: 30000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener('abort', onAbort);
          const responseHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (v === undefined) continue;
            if (Array.isArray(v)) {
              for (const item of v) responseHeaders.append(k, item);
            } else {
              responseHeaders.set(k, v);
            }
          }
          const status = res.statusCode ?? 502;
          const body = status === 204 || status === 304 ? null : Buffer.concat(chunks);
          resolve(new Response(body, { status, headers: responseHeaders }));
        });
        res.on('error', (err) => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener('abort', onAbort);
          reject(err);
        });
      },
    );
    const onAbort = () => {
      if (settled) return;
      settled = true;
      req.destroy();
      reject(signal?.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      reject(err);
    });
    req.on('timeout', () => {
      req.destroy(Object.assign(new Error('Request timed out'), { name: 'AbortError' }));
    });
    if (bodyBuf && bodyBuf.length > 0) {
      req.end(bodyBuf);
    } else {
      req.end();
    }
  });
}
