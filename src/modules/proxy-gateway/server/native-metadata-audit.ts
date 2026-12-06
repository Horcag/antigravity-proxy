import crypto from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { logger } from '../../../shared/logging/logger';
import { extractSanitizedOperation, maskAccountId } from './cloudcode-diagnostics';
import { decompressBody } from './cloudcode-request-adapter';
import type { AccountLeaseTokenData } from './account-lease-token-types';

const FALLBACK_PROJECTS = new Set(['silver-orbit-5m7qc']);
const SAFE_HEADER_VALUE_ALLOWLIST = new Set([
  'user-agent',
  'x-goog-api-client',
  'content-type',
  'content-encoding',
  'accept',
  'accept-encoding',
  'grpc-encoding',
  'grpc-accept-encoding',
  'te',
]);
const IDENTITY_HEADER_PATTERN =
  /^(x-client|x-device|x-machine|x-install|x-session|x-conversation|x-trace|x-cloud-trace|x-goog-user|x-goog-.*id|x-ide|x-user|x-request|x-forwarded|cookie|baggage|traceparent)/i;
const IDENTITY_JSON_KEYS = [
  'project',
  'duetProject',
  'sessionId',
  'session_id',
  'conversationId',
  'conversation_id',
  'userId',
  'user_id',
  'requestId',
  'request_id',
  'requestType',
  'userAgent',
  'ideType',
  'ideVersion',
  'ideName',
  'clientId',
  'deviceId',
  'machineId',
  'installationId',
] as const;

const MAX_ENVELOPES = 40;
const MAX_SHARED_SIGNAL_KEYS = 200;
const LOG_DEDUPE_WINDOW_MS = 5 * 60_000;

export type ProjectAlignmentStatus =
  | 'absent'
  | 'same_as_account'
  | 'rewritten'
  | 'leaked_mismatch'
  | 'unverified_missing_account_project'
  | 'passthrough';

export interface SuspiciousHeaderSummary {
  name: string;
  valueHash: string;
  cookieNames?: string[];
  changedFromIncoming: boolean;
}

export interface NativeEnvelopeAuditEntry {
  observedAt: number;
  operation: string;
  isControlPlane: boolean;
  accountTag: string;
  isNativeClientAccount: boolean;
  transportKey: string;
  hasDedicatedProxy: boolean;
  alignProjectContext: boolean;
  incomingHeaderNames: string[];
  outgoingHeaderNames: string[];
  removedHeaderNames: string[];
  safeHeaderValues: Record<string, string>;
  suspiciousHeaders: SuspiciousHeaderSummary[];
  jsonTopKeys: string[];
  jsonRequestKeys: string[];
  jsonMetadataKeys: string[];
  jsonIdentityFields: Record<string, string>;
  projectStatus: ProjectAlignmentStatus;
  userProjectHeaderStatus: ProjectAlignmentStatus;
}

export interface PoolProjectAuditSnapshot {
  auditedAt: number;
  totalAccounts: number;
  accountsWithProjectId: number;
  accountsMissingProjectId: number;
  accountsWithFallbackProjectId: number;
  accountsWithDedicatedProxy: number;
  duplicateProjectGroups: Array<{ projectHash: string; accountCount: number }>;
  uniqueProjectIds: number;
}

export interface CrossAccountSharedSignal {
  signal: string;
  valueHash: string;
  accountCount: number;
  accountTags: string[];
  lastSeenAt: number;
}

export interface NativeMetadataAuditSnapshot {
  poolProjectAudit: PoolProjectAuditSnapshot | null;
  observedEnvelopes: NativeEnvelopeAuditEntry[];
  crossAccountSharedSignals: CrossAccountSharedSignal[];
}

function shortHash(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex').slice(0, 10);
}

function headerToString(value: string | string[] | undefined): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.join(', ');
  return undefined;
}

function extractCookieNames(raw: string): string[] {
  return raw
    .split(';')
    .map((part) => part.split('=', 1)[0]?.trim())
    .filter((name): name is string => Boolean(name))
    .sort();
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function extractJsonProject(parsed: Record<string, unknown> | null): string | undefined {
  if (!parsed) return undefined;
  if (typeof parsed.project === 'string' && parsed.project.trim()) return parsed.project.trim();
  const reqObj = asObject(parsed.request);
  if (reqObj && typeof reqObj.project === 'string' && reqObj.project.trim()) return reqObj.project.trim();
  return undefined;
}

function classifyProjectStatus(params: {
  isControlPlane: boolean;
  incomingProject?: string;
  outgoingProject?: string;
  accountProjectId?: string;
}): ProjectAlignmentStatus {
  if (params.isControlPlane) return 'passthrough';
  if (!params.incomingProject && !params.outgoingProject) return 'absent';
  const expected = params.accountProjectId?.trim();
  if (!expected) return 'unverified_missing_account_project';
  if (params.outgoingProject === expected) {
    return params.incomingProject && params.incomingProject !== expected
      ? 'rewritten'
      : 'same_as_account';
  }
  return 'leaked_mismatch';
}

function collectJsonIdentityFields(parsed: Record<string, unknown> | null): {
  topKeys: string[];
  requestKeys: string[];
  metadataKeys: string[];
  identityFields: Record<string, string>;
} {
  if (!parsed) return { topKeys: [], requestKeys: [], metadataKeys: [], identityFields: {} };
  const topKeys = Object.keys(parsed).sort();
  const reqObj = asObject(parsed.request);
  const requestKeys = reqObj ? Object.keys(reqObj).sort() : [];
  const topMeta = asObject(parsed.metadata);
  const reqMeta = reqObj ? asObject(reqObj.metadata) : null;
  const metaKeys = new Set<string>([
    ...Object.keys(topMeta ?? {}),
    ...Object.keys(reqMeta ?? {}),
  ]);
  const identityFields: Record<string, string> = {};
  const recordField = (prefix: string, container: Record<string, unknown> | null) => {
    if (!container) return;
    for (const key of IDENTITY_JSON_KEYS) {
      const val = container[key];
      if (typeof val === 'string' && val.trim()) {
        const trimmed = val.trim();
        const fullKey = prefix ? `${prefix}.${key}` : key;
        identityFields[fullKey] =
          key === 'ideType' || key === 'ideVersion' || key === 'ideName' || key === 'requestType' || key === 'userAgent'
            ? trimmed.slice(0, 80)
            : `hash:${shortHash(trimmed)}`;
      }
    }
  };
  recordField('', parsed);
  recordField('request', reqObj);
  recordField('metadata', topMeta);
  recordField('request.metadata', reqMeta);
  return { topKeys, requestKeys, metadataKeys: [...metaKeys].sort(), identityFields };
}

class NativeMetadataAuditor {
  private poolAudit: PoolProjectAuditSnapshot | null = null;
  private envelopes = new Map<string, NativeEnvelopeAuditEntry>();
  private signalAccounts = new Map<string, { signal: string; valueHash: string; accounts: Set<string>; lastSeenAt: number }>();
  private lastLoggedAt = new Map<string, number>();

  private isTestEnv(): boolean {
    return process.env.NODE_ENV === 'test' || process.env.VITEST === 'true';
  }

  auditPool(tokens: ReadonlyMap<string, AccountLeaseTokenData>, now = Date.now()): PoolProjectAuditSnapshot {
    let totalAccounts = 0;
    let accountsWithProjectId = 0;
    let accountsMissingProjectId = 0;
    let accountsWithFallbackProjectId = 0;
    let accountsWithDedicatedProxy = 0;
    const projectCounts = new Map<string, number>();

    for (const token of tokens.values()) {
      if (token.status === 'expired') continue;
      totalAccounts++;
      if (token.upstream_proxy_url?.trim()) accountsWithDedicatedProxy++;
      const pid = token.project_id?.trim();
      if (!pid) {
        accountsMissingProjectId++;
      } else if (FALLBACK_PROJECTS.has(pid)) {
        accountsWithFallbackProjectId++;
      } else {
        accountsWithProjectId++;
        projectCounts.set(pid, (projectCounts.get(pid) ?? 0) + 1);
      }
    }

    const duplicateProjectGroups = [...projectCounts.entries()]
      .filter(([, count]) => count > 1)
      .map(([pid, accountCount]) => ({ projectHash: shortHash(pid), accountCount }));

    const snapshot: PoolProjectAuditSnapshot = {
      auditedAt: now,
      totalAccounts,
      accountsWithProjectId,
      accountsMissingProjectId,
      accountsWithFallbackProjectId,
      accountsWithDedicatedProxy,
      duplicateProjectGroups,
      uniqueProjectIds: projectCounts.size,
    };
    this.poolAudit = snapshot;

    if (!this.isTestEnv() && totalAccounts > 0) {
      logger.info(`[NativeMetadataAudit] pool_project_audit ${JSON.stringify(snapshot)}`);
    }
    return snapshot;
  }

  observe(params: {
    urlPath: string;
    isControlPlane: boolean;
    incomingHeaders: IncomingHttpHeaders | Record<string, string | string[] | undefined>;
    outgoingHeaders: Record<string, string | string[]>;
    incomingBody?: Record<string, unknown> | null;
    outgoingBodyBuffer?: Buffer;
    accountId?: string;
    accountProjectId?: string;
    nativeClientAccountId?: string | null;
    transportKey: string;
    hasDedicatedProxy: boolean;
    alignProjectContext: boolean;
    now?: number;
  }): NativeEnvelopeAuditEntry {
    const now = params.now ?? Date.now();
    const operation = extractSanitizedOperation(params.urlPath);
    const accountTag = params.accountId ? maskAccountId(params.accountId) : 'client:passthrough';
    const isNativeClientAccount = Boolean(
      params.isControlPlane ||
      (params.accountId && params.nativeClientAccountId && params.accountId === params.nativeClientAccountId),
    );

    const inHeadersNorm = new Map<string, string>();
    for (const [k, v] of Object.entries(params.incomingHeaders)) {
      const lower = k.toLowerCase();
      if (lower.startsWith(':')) continue;
      const str = headerToString(v);
      if (str !== undefined) inHeadersNorm.set(lower, str);
    }
    const outHeadersNorm = new Map<string, string>();
    for (const [k, v] of Object.entries(params.outgoingHeaders)) {
      const lower = k.toLowerCase();
      const str = headerToString(v);
      if (str !== undefined) outHeadersNorm.set(lower, str);
    }

    const incomingHeaderNames = [...inHeadersNorm.keys()].sort();
    const outgoingHeaderNames = [...outHeadersNorm.keys()].sort();
    const removedHeaderNames = incomingHeaderNames.filter((h) => !outHeadersNorm.has(h));

    const safeHeaderValues: Record<string, string> = {};
    const suspiciousHeaders: SuspiciousHeaderSummary[] = [];
    for (const [name, outVal] of outHeadersNorm.entries()) {
      if (SAFE_HEADER_VALUE_ALLOWLIST.has(name)) {
        safeHeaderValues[name] = outVal.slice(0, 160);
      }
      if (IDENTITY_HEADER_PATTERN.test(name)) {
        const inVal = inHeadersNorm.get(name);
        suspiciousHeaders.push({
          name,
          valueHash: shortHash(outVal),
          ...(name === 'cookie' ? { cookieNames: extractCookieNames(outVal) } : {}),
          changedFromIncoming: inVal !== outVal,
        });
      }
    }

    let outgoingParsed: Record<string, unknown> | null = params.incomingBody ?? null;
    if (params.outgoingBodyBuffer && params.outgoingBodyBuffer.length > 0 && params.alignProjectContext) {
      try {
        const decomp = decompressBody(params.outgoingBodyBuffer, outHeadersNorm.get('content-encoding'));
        const parsedOut = !decomp.error && decomp.text ? (JSON.parse(decomp.text) as unknown) : null;
        if (asObject(parsedOut)) outgoingParsed = parsedOut as Record<string, unknown>;
      } catch { /* Non-JSON payload; keep incoming parsed structure. */ }
    }

    const jsonInfo = collectJsonIdentityFields(outgoingParsed);
    const incomingProject = extractJsonProject(params.incomingBody ?? null);
    const outgoingProject = extractJsonProject(outgoingParsed) ??
      (params.alignProjectContext && params.accountProjectId && incomingProject ? params.accountProjectId.trim() : incomingProject);

    const projectStatus = classifyProjectStatus({
      isControlPlane: params.isControlPlane,
      incomingProject,
      outgoingProject,
      accountProjectId: params.accountProjectId,
    });
    const userProjectHeaderStatus = classifyProjectStatus({
      isControlPlane: params.isControlPlane,
      incomingProject: inHeadersNorm.get('x-goog-user-project'),
      outgoingProject: outHeadersNorm.get('x-goog-user-project'),
      accountProjectId: params.accountProjectId,
    });

    if (!params.isControlPlane && params.accountId) {
      const accountKey = `acct:${shortHash(params.accountId)}`;
      if (outgoingProject) this.trackSignal('json.project', shortHash(outgoingProject), accountKey, now);
      for (const sh of suspiciousHeaders) {
        this.trackSignal(`header.${sh.name}`, sh.valueHash, accountKey, now);
      }
      for (const [field, val] of Object.entries(jsonInfo.identityFields)) {
        if (field === 'project' || field === 'request.project') continue;
        if (val.startsWith('hash:')) {
          this.trackSignal(`json.${field}`, val.slice(5), accountKey, now);
        }
      }
    }

    const entry: NativeEnvelopeAuditEntry = {
      observedAt: now,
      operation,
      isControlPlane: params.isControlPlane,
      accountTag,
      isNativeClientAccount,
      transportKey: params.transportKey.startsWith('account:')
        ? `account:${maskAccountId(params.transportKey.slice(8))}`
        : params.transportKey,
      hasDedicatedProxy: params.hasDedicatedProxy,
      alignProjectContext: params.alignProjectContext,
      incomingHeaderNames,
      outgoingHeaderNames,
      removedHeaderNames,
      safeHeaderValues,
      suspiciousHeaders,
      jsonTopKeys: jsonInfo.topKeys,
      jsonRequestKeys: jsonInfo.requestKeys,
      jsonMetadataKeys: jsonInfo.metadataKeys,
      jsonIdentityFields: jsonInfo.identityFields,
      projectStatus,
      userProjectHeaderStatus,
    };

    const dedupeKey = [
      operation,
      params.isControlPlane ? 'cp' : 'inf',
      incomingHeaderNames.join(','),
      jsonInfo.topKeys.join(','),
      jsonInfo.requestKeys.join(','),
      jsonInfo.metadataKeys.join(','),
      projectStatus,
      userProjectHeaderStatus,
    ].join('|');

    if (this.envelopes.size >= MAX_ENVELOPES && !this.envelopes.has(dedupeKey)) {
      const oldest = this.envelopes.keys().next().value;
      if (oldest) this.envelopes.delete(oldest);
    }
    this.envelopes.set(dedupeKey, entry);

    const hasLeakRisk =
      projectStatus === 'leaked_mismatch' ||
      projectStatus === 'unverified_missing_account_project' ||
      userProjectHeaderStatus === 'leaked_mismatch' ||
      userProjectHeaderStatus === 'unverified_missing_account_project';

    const lastLog = this.lastLoggedAt.get(dedupeKey) ?? 0;
    if (!this.isTestEnv() && (lastLog === 0 || (hasLeakRisk && now - lastLog >= LOG_DEDUPE_WINDOW_MS))) {
      this.lastLoggedAt.set(dedupeKey, now);
      const line = `[NativeMetadataAudit] envelope ${JSON.stringify(entry)}`;
      if (hasLeakRisk) logger.warn(line);
      else logger.info(line);
    }

    return entry;
  }

  getSnapshot(): NativeMetadataAuditSnapshot {
    const crossAccountSharedSignals: CrossAccountSharedSignal[] = [];
    for (const item of this.signalAccounts.values()) {
      if (item.accounts.size > 1) {
        crossAccountSharedSignals.push({
          signal: item.signal,
          valueHash: item.valueHash,
          accountCount: item.accounts.size,
          accountTags: [...item.accounts].sort(),
          lastSeenAt: item.lastSeenAt,
        });
      }
    }
    crossAccountSharedSignals.sort((a, b) => b.accountCount - a.accountCount || a.signal.localeCompare(b.signal));
    return {
      poolProjectAudit: this.poolAudit ? { ...this.poolAudit } : null,
      observedEnvelopes: [...this.envelopes.values()],
      crossAccountSharedSignals,
    };
  }

  resetForTesting(): void {
    this.poolAudit = null;
    this.envelopes.clear();
    this.signalAccounts.clear();
    this.lastLoggedAt.clear();
  }

  private trackSignal(signal: string, valueHash: string, accountTag: string, now: number): void {
    const key = `${signal}:${valueHash}`;
    let entry = this.signalAccounts.get(key);
    if (!entry) {
      if (this.signalAccounts.size >= MAX_SHARED_SIGNAL_KEYS) {
        const oldest = this.signalAccounts.keys().next().value;
        if (oldest) this.signalAccounts.delete(oldest);
      }
      entry = { signal, valueHash, accounts: new Set(), lastSeenAt: now };
      this.signalAccounts.set(key, entry);
    }
    const prevSize = entry.accounts.size;
    entry.accounts.add(accountTag);
    entry.lastSeenAt = now;
    if (!this.isTestEnv() && prevSize < 2 && entry.accounts.size >= 2) {
      logger.warn(
        `[NativeMetadataAudit] cross_account_shared_signal ${JSON.stringify({
          signal,
          valueHash,
          accountCount: entry.accounts.size,
          accountTags: [...entry.accounts].sort(),
        })}`,
      );
    }
  }
}

export const nativeMetadataAuditor = new NativeMetadataAuditor();
