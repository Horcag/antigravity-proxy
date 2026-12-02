import type http from 'node:http';
import type { Readable } from 'node:stream';
import type { CloudQuotaGroup } from '@/modules/cloud-account/types';
import { classifyModelQuotaPool, classifyQuotaBucketPool } from './account-lease-quota-policy';
import { decompressBody } from './cloudcode-request-adapter';
import { normalizeModelId } from './account-lease-token-types';
import type { PassiveNativeQuotaObserver } from './passive-native-quota';

export type QuotaProjectionEndpointKind =
  | 'fetchAvailableModels'
  | 'retrieveUserQuotaSummary'
  | 'retrieveUserQuota';

export interface PoolModelQuotaEntry {
  remainingFraction: number;
  resetTime?: string;
}

export interface PoolAccountQuotaProjection {
  accountId: string;
  models: Record<string, PoolModelQuotaEntry>;
  quotaGroups: CloudQuotaGroup[];
}

export interface PoolQuotaProjectionSnapshot {
  accounts: PoolAccountQuotaProjection[];
}

export function getQuotaProjectionEndpointKind(urlPath: string): QuotaProjectionEndpointKind | null {
  let pathname = urlPath;
  try {
    pathname = new URL(urlPath, 'https://cloudcode.googleapis.com').pathname;
  } catch {
    // Use raw urlPath fallback when URL parsing fails.
  }

  if (pathname.endsWith(':fetchAvailableModels')) return 'fetchAvailableModels';
  if (pathname.endsWith(':retrieveUserQuotaSummary')) return 'retrieveUserQuotaSummary';
  if (pathname.endsWith(':retrieveUserQuota')) return 'retrieveUserQuota';
  return null;
}

function clampFraction(value: unknown): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  if (num >= 1) return 1;
  return num;
}

function roundFraction(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function parseTimestampMs(iso: string | undefined): number | null {
  if (!iso || typeof iso !== 'string' || !iso.trim()) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function pickEarliestResetTime(resetTimes: Array<string | undefined>): string | undefined {
  let bestIso: string | undefined;
  let bestMs = Number.POSITIVE_INFINITY;
  for (const iso of resetTimes) {
    const ms = parseTimestampMs(iso);
    if (ms !== null && ms < bestMs) {
      bestMs = ms;
      bestIso = iso;
    }
  }
  return bestIso;
}

function aggregateSamples(
  samples: Array<{ remainingFraction: number; resetTime?: string }>,
): { remainingFraction: number; resetTime?: string } | null {
  if (samples.length === 0) return null;

  let sum = 0;
  let hasPositive = false;
  for (const sample of samples) {
    const frac = clampFraction(sample.remainingFraction);
    sum += frac;
    if (frac > 0) hasPositive = true;
  }

  if (hasPositive) {
    const avg = sum / samples.length;
    const projected = Math.min(1, Math.max(0.01, roundFraction(avg)));
    const positiveReset = pickEarliestResetTime(
      samples.filter((s) => clampFraction(s.remainingFraction) > 0).map((s) => s.resetTime),
    );
    return {
      remainingFraction: projected,
      ...(positiveReset ? { resetTime: positiveReset } : {}),
    };
  }

  const earliestReset = pickEarliestResetTime(samples.map((s) => s.resetTime));
  return {
    remainingFraction: 0,
    ...(earliestReset ? { resetTime: earliestReset } : {}),
  };
}

function lookupModelEntry(
  models: Record<string, PoolModelQuotaEntry>,
  modelId: string,
): PoolModelQuotaEntry | undefined {
  if (models[modelId]) return models[modelId];
  const normalized = normalizeModelId(modelId);
  if (normalized && models[normalized]) return models[normalized];
  const lower = (normalized ?? modelId).toLowerCase();
  if (models[lower]) return models[lower];
  return undefined;
}

function applyQuota(target: Record<string, unknown>, sample: PoolModelQuotaEntry): boolean {
  let modified = false;
  if (sample.remainingFraction !== clampFraction(target.remainingFraction ?? 0)) {
    target.remainingFraction = sample.remainingFraction;
    modified = true;
  }
  if (sample.resetTime && sample.resetTime !== target.resetTime) {
    target.resetTime = sample.resetTime;
    modified = true;
  }
  return modified;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function getModelQuota(
  modelId: string,
  snapshot: PoolQuotaProjectionSnapshot,
): PoolModelQuotaEntry | null {
  const samples = snapshot.accounts.flatMap(({ models }) => {
    const entry = lookupModelEntry(models, modelId);
    return entry ? [entry] : [];
  });
  return aggregateSamples(samples);
}

function projectFetchAvailableModels(
  payload: Record<string, unknown>,
  snapshot: PoolQuotaProjectionSnapshot,
): boolean {
  const models = asRecord(payload.models);
  if (!models) return false;

  let modified = false;
  for (const [modelId, rawModel] of Object.entries(models)) {
    const model = asRecord(rawModel);
    const sample = getModelQuota(modelId, snapshot);
    if (!model || !sample) continue;
    const quota = asRecord(model.quotaInfo);
    if (quota) {
      if (applyQuota(quota, sample)) modified = true;
    } else if (model.quotaInfo === undefined) {
      model.quotaInfo = sample;
      modified = true;
    }
  }
  return modified;
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function summaryWindow(window: unknown, bucketId: unknown): string {
  return (stringValue(window) || stringValue(bucketId)).trim().toLowerCase();
}

function summaryPool(displayName: string, bucketIds: string[]) {
  for (const id of bucketIds) {
    const pool = classifyQuotaBucketPool('', id);
    if (pool) return pool;
  }
  return classifyQuotaBucketPool(displayName, '');
}

function projectRetrieveUserQuotaSummary(
  payload: Record<string, unknown>,
  snapshot: PoolQuotaProjectionSnapshot,
): boolean {
  if (!Array.isArray(payload.groups)) return false;

  let modified = false;
  for (const rawGroup of payload.groups) {
    const group = asRecord(rawGroup);
    if (!Array.isArray(group?.buckets)) continue;
    const buckets = group.buckets.map(asRecord).filter((bucket) => bucket !== undefined);
    const pool = summaryPool(stringValue(group.displayName), buckets.map((bucket) => stringValue(bucket.bucketId)));
    if (!pool) continue;
    const windows = buckets.map((bucket) => summaryWindow(bucket.window, bucket.bucketId));
    if (windows.length === 0 || windows.some((window) => !window)) continue;

    const candidates = snapshot.accounts.flatMap((account) => {
      const models = Object.entries(account.models).filter(([modelId]) => classifyModelQuotaPool(modelId) === pool);
      if (models.length === 0) return [];
      const hasModelCapacity = models.some(([, quota]) => quota.remainingFraction > 0);
      return account.quotaGroups.flatMap((candidate) => {
        if (summaryPool(candidate.display_name, candidate.buckets.map((bucket) => bucket.bucket_id)) !== pool) return [];
        const candidateBuckets = new Map(candidate.buckets.map((bucket) =>
          [summaryWindow(bucket.window, bucket.bucket_id), bucket] as const));
        const complete = windows.map((window) => candidateBuckets.get(window));
        if (!complete.every((bucket) => bucket !== undefined)) return [];
        const hasQuota = complete.every((bucket) => clampFraction(bucket.remaining_fraction) > 0);
        const blockingWindows = complete.filter((bucket) => clampFraction(bucket.remaining_fraction) === 0);
        const availableAt = Math.max(...blockingWindows.map((bucket) => parseTimestampMs(bucket.reset_time) ?? Infinity));
        return [{ buckets: complete, hasQuota, hasModelCapacity, availableAt }];
      });
    });
    // Quota on different accounts cannot satisfy the two windows together.
    const usable = candidates.filter(({ hasQuota, hasModelCapacity }) => hasQuota && hasModelCapacity);
    const exhausted = candidates.filter(({ hasQuota }) => !hasQuota)
      .sort((a, b) => a.availableAt - b.availableAt)[0];
    const selected = usable.length > 0 ? usable : exhausted ? [exhausted] : [];

    for (const [index, bucket] of buckets.entries()) {
      const sample = aggregateSamples(selected.map((candidate) => ({
        remainingFraction: candidate.buckets[index].remaining_fraction,
        resetTime: candidate.buckets[index].reset_time,
      })));
      if (sample && applyQuota(bucket, sample)) modified = true;
    }
  }
  return modified;
}

function projectRetrieveUserQuota(
  payload: Record<string, unknown>,
  snapshot: PoolQuotaProjectionSnapshot,
): boolean {
  if (!Array.isArray(payload.buckets)) return false;

  let modified = false;
  for (const item of payload.buckets) {
    const bucket = asRecord(item);
    const modelId = stringValue(bucket?.modelId);
    const sample = modelId ? getModelQuota(modelId, snapshot) : null;
    if (bucket && sample && applyQuota(bucket, sample)) modified = true;
  }
  return modified;
}

export function projectPoolQuotaPayload(
  endpointKind: QuotaProjectionEndpointKind,
  payload: unknown,
  snapshot: PoolQuotaProjectionSnapshot,
): { modified: boolean; payload: unknown } {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { modified: false, payload };
  }
  if (!snapshot || !Array.isArray(snapshot.accounts) || snapshot.accounts.length === 0) {
    return { modified: false, payload };
  }

  const record = payload as Record<string, unknown>;
  let modified = false;
  switch (endpointKind) {
    case 'fetchAvailableModels':
      modified = projectFetchAvailableModels(record, snapshot);
      break;
    case 'retrieveUserQuotaSummary':
      modified = projectRetrieveUserQuotaSummary(record, snapshot);
      break;
    case 'retrieveUserQuota':
      modified = projectRetrieveUserQuota(record, snapshot);
      break;
  }

  return { modified, payload: record };
}

export function projectPoolQuotaResponseBuffer(
  urlPath: string,
  rawBuffer: Buffer,
  contentEncoding: string | string[] | undefined,
  snapshot: PoolQuotaProjectionSnapshot | undefined,
  onObserved?: (endpointKind: QuotaProjectionEndpointKind, rawPayload: Record<string, unknown>) => void,
): { body: Buffer; modified: boolean } {
  const endpointKind = getQuotaProjectionEndpointKind(urlPath);
  if (!endpointKind || rawBuffer.length === 0) {
    return { body: rawBuffer, modified: false };
  }

  const decomp = decompressBody(rawBuffer, contentEncoding);
  if (decomp.error || !decomp.text) {
    return { body: rawBuffer, modified: false };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(decomp.text);
  } catch {
    return { body: rawBuffer, modified: false };
  }

  if (onObserved && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    try {
      onObserved(endpointKind, parsed as Record<string, unknown>);
    } catch { /* Passive quota observation must never disrupt response projection. */ }
  }

  if (!snapshot || snapshot.accounts.length === 0) {
    return { body: rawBuffer, modified: false };
  }

  const result = projectPoolQuotaPayload(endpointKind, parsed, snapshot);
  if (!result.modified) {
    return { body: rawBuffer, modified: false };
  }

  return {
    body: Buffer.from(JSON.stringify(result.payload), 'utf-8'),
    modified: true,
  };
}

export async function tryBufferAndProjectQuotaResponse(params: {
  urlPath: string;
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  firstChunk: Buffer | null;
  bodyStream: Readable;
  req: { once?: (...args: any[]) => any; removeListener?: (...args: any[]) => any };
  res: { once?: (...args: any[]) => any; removeListener?: (...args: any[]) => any; destroyed?: boolean };
  isClientAborted: () => boolean;
  getSnapshot?: () => PoolQuotaProjectionSnapshot;
  onObservedUpstreamQuota?: PassiveNativeQuotaObserver;
  authorizationHeader?: string | string[];
}): Promise<
  | { handled: false; initialChunk: Buffer | null }
  | { handled: true; aborted: true }
  | { handled: true; aborted: false; headers: http.IncomingHttpHeaders; body: Buffer }
> {
  if (params.statusCode !== 200 || !params.getSnapshot || !getQuotaProjectionEndpointKind(params.urlPath)
      || !params.headers['content-type']?.toLowerCase().startsWith('application/json')) {
    return { handled: false, initialChunk: params.firstChunk };
  }

  const MAX_BYTES = 4 * 1024 * 1024;
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let overflowed = false;
  if (params.firstChunk && params.firstChunk.length > 0) {
    chunks.push(params.firstChunk);
    totalBytes += params.firstChunk.length;
    if (totalBytes > MAX_BYTES) overflowed = true;
  }

  if (!overflowed && !params.bodyStream.readableEnded) {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finishResolve = () => { if (!settled) { settled = true; cleanup(); resolve(); } };
      const finishReject = (err: Error) => { if (!settled) { settled = true; cleanup(); reject(err); } };
      const onData = (chunk: Buffer) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        chunks.push(buf);
        if (totalBytes > MAX_BYTES) {
          overflowed = true;
          params.bodyStream.pause();
          finishResolve();
        }
      };
      const onEnd = () => finishResolve();
      const onClose = () => {
        if (params.bodyStream.readableEnded || params.isClientAborted() || params.res.destroyed) {
          finishResolve();
        } else {
          finishReject(new Error('Upstream quota metadata stream closed prematurely'));
        }
      };
      const onError = (err: Error) => finishReject(err);
      const onClientAbort = () => {
        if (params.isClientAborted() || params.res.destroyed) {
          finishResolve();
        }
      };
      const cleanup = () => {
        params.bodyStream.removeListener('data', onData);
        params.bodyStream.removeListener('end', onEnd);
        params.bodyStream.removeListener('close', onClose);
        params.bodyStream.removeListener('error', onError);
        params.req.removeListener?.('aborted', onClientAbort);
        params.res.removeListener?.('close', onClientAbort);
      };
      params.bodyStream.on('data', onData);
      params.bodyStream.once('end', onEnd);
      params.bodyStream.once('close', onClose);
      params.bodyStream.once('error', onError);
      params.req.once?.('aborted', onClientAbort);
      params.res.once?.('close', onClientAbort);
      params.bodyStream.resume();
    });
  }

  if (params.isClientAborted() || params.res.destroyed) {
    params.bodyStream.destroy();
    return { handled: true, aborted: true };
  }

  if (overflowed) {
    return { handled: false, initialChunk: Buffer.concat(chunks) };
  }

  if (!params.bodyStream.readableEnded) {
    throw new Error('Upstream quota metadata stream did not reach EOF');
  }

  const rawPayload = Buffer.concat(chunks);
  const auth = Array.isArray(params.authorizationHeader) ? params.authorizationHeader[0] : params.authorizationHeader;
  const projected = projectPoolQuotaResponseBuffer(
    params.urlPath,
    rawPayload,
    params.headers['content-encoding'],
    params.getSnapshot(),
    params.onObservedUpstreamQuota
      ? (kind, payload) => params.onObservedUpstreamQuota?.(kind, payload, auth)
      : undefined,
  );
  if (projected.modified) {
    const outHeaders: http.IncomingHttpHeaders = { ...params.headers };
    delete outHeaders['content-encoding'];
    delete outHeaders['transfer-encoding'];
    delete outHeaders.etag;
    delete outHeaders.digest;
    delete outHeaders['content-digest'];
    outHeaders['content-length'] = String(projected.body.length);
    return { handled: true, aborted: false, headers: outHeaders, body: projected.body };
  }
  return { handled: true, aborted: false, headers: params.headers, body: rawPayload };
}
