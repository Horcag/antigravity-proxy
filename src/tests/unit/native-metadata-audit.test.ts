import zlib from 'node:zlib';
import { beforeEach, describe, expect, it } from 'vitest';
import { composeAttemptRequest } from '@/modules/proxy-gateway/server/cloudcode-request-adapter';
import { nativeMetadataAuditor } from '@/modules/proxy-gateway/server/native-metadata-audit';
import type { AccountLeaseTokenData } from '@/modules/proxy-gateway/server/account-lease-token-types';

function makeToken(id: string, projectId?: string, proxyUrl?: string): AccountLeaseTokenData {
  return {
    account_id: id,
    email: `${id}@example.com`,
    access_token: `tok-${id}`,
    refresh_token: `ref-${id}`,
    token_type: 'Bearer',
    expires_in: 3600,
    expiry_timestamp: 9999999999,
    project_id: projectId,
    upstream_proxy_url: proxyUrl,
    status: 'active',
    model_quotas: {},
    model_limits: {},
    model_reset_times: {},
    model_forwarding_rules: {},
  };
}

describe('nativeMetadataAuditor', () => {
  beforeEach(() => {
    nativeMetadataAuditor.resetForTesting();
  });

  it('audits pool project_id completeness, fallback usage, duplicates, and dedicated proxies', () => {
    const tokens = new Map<string, AccountLeaseTokenData>([
      ['acc-1', makeToken('acc-1', 'proj-alpha', 'http://127.0.0.1:9001')],
      ['acc-2', makeToken('acc-2', 'proj-beta')],
      ['acc-3', makeToken('acc-3', 'proj-beta')],
      ['acc-4', makeToken('acc-4', undefined)],
      ['acc-5', makeToken('acc-5', 'silver-orbit-5m7qc')],
    ]);

    const report = nativeMetadataAuditor.auditPool(tokens, 1_000_000);
    expect(report).toMatchObject({
      totalAccounts: 5,
      accountsWithProjectId: 3,
      accountsMissingProjectId: 1,
      accountsWithFallbackProjectId: 1,
      accountsWithDedicatedProxy: 1,
      uniqueProjectIds: 2,
    });
    expect(report.duplicateProjectGroups).toHaveLength(1);
    expect(report.duplicateProjectGroups[0].accountCount).toBe(2);
  });

  it('detects rewritten vs leaked project context (including gzip body) without exposing secrets or prompts', () => {
    const incomingJson = {
      model: 'gemini-4-neon-high',
      project: 'ide-main-project',
      requestId: 'req-secret-123',
      unknownNested: { installUuid: '123e4567-e89b-12d3-a456-426614174000' },
      request: {
        contents: [{ role: 'user', parts: [{ text: 'TOP SECRET PROMPT' }] }],
        systemInstruction: { parts: [{ text: 'Signed in user: lozzagara78@gmail.com' }] },
        generationConfig: { temperature: 0.2, thinkingConfig: { thinkingBudget: 1024 } },
        labels: {
          surface: 'antigravity',
          installation_id: '550e8400-e29b-41d4-a716-446655440000',
        },
        sessionId: 'sess-shared-xyz',
      },
    };
    const rawBody = zlib.gzipSync(Buffer.from(JSON.stringify(incomingJson), 'utf-8'));
    const incomingHeaders = {
      authorization: 'Bearer ya29.SECRET_CLIENT_TOKEN',
      'content-type': 'application/json',
      'content-encoding': 'gzip',
      'user-agent': 'antigravity/hub/2.38.0 (aidev_client; os_type=linux; arch=amd64)',
      'x-goog-user-project': 'ide-main-project',
      'x-client-data': 'CJa2yQEIpLbJAQ==',
      cookie: 'ag_console=secret123; SID=google_secret',
    };

    // Case 1: aligned to account-2 project_id -> rewritten cleanly
    const aligned = composeAttemptRequest({
      rawBody,
      reqHeaders: incomingHeaders,
      targetHost: 'daily-cloudcode-pa.googleapis.com',
      method: 'POST',
      urlPath: '/v1internal:streamGenerateContent?alt=sse',
      accessToken: 'ya29.ACCOUNT_2_TOKEN',
      alignProjectContext: true,
      accountProjectId: 'acc2-project',
    });
    const entry1 = nativeMetadataAuditor.observe({
      urlPath: aligned.urlPath,
      isControlPlane: false,
      incomingHeaders,
      outgoingHeaders: aligned.headers,
      incomingBody: incomingJson,
      outgoingBodyBuffer: aligned.payloadToSend,
      accountId: 'account-2-uuid',
      accountProjectId: 'acc2-project',
      nativeClientAccountId: 'account-1-uuid',
      nativeClientEmail: 'lozzagara78@gmail.com',
      transportKey: 'account:account-2-uuid',
      hasDedicatedProxy: false,
      alignProjectContext: true,
      now: 2_000_000,
    });

    expect(entry1.projectStatus).toBe('rewritten');
    expect(entry1.userProjectHeaderStatus).toBe('rewritten');
    expect(entry1.jsonLabelKeys).toEqual(['request.installation_id', 'request.surface']);
    expect(entry1.jsonLabels['request.surface']).toMatchObject({ shape: 'enum', safeValue: 'antigravity' });
    expect(entry1.jsonLabels['request.installation_id']).toMatchObject({ shape: 'uuid' });
    expect(entry1.jsonLabels['request.installation_id'].safeValue).toBeUndefined();
    expect(entry1.jsonExtraFields['unknownNested.installUuid']).toMatchObject({ shape: 'uuid' });
    expect(entry1.jsonGenerationConfigKeys).toEqual(['temperature', 'thinkingConfig']);
    expect(entry1.systemInstructionContainsNativeEmail).toBe(true);
    expect(JSON.stringify(entry1)).not.toContain('TOP SECRET PROMPT');
    expect(JSON.stringify(entry1)).not.toContain('lozzagara78@gmail.com');
    expect(JSON.stringify(entry1)).not.toContain('550e8400-e29b-41d4-a716-446655440000');
    expect(JSON.stringify(entry1)).not.toContain('SECRET_CLIENT_TOKEN');
    expect(JSON.stringify(entry1)).not.toContain('ACCOUNT_2_TOKEN');
    expect(JSON.stringify(entry1)).not.toContain('google_secret');
    expect(entry1.suspiciousHeaders.find((h) => h.name === 'cookie')?.cookieNames).toEqual(['SID']);

    // Case 2: account-3 missing project_id -> flags unverified_missing_account_project & cross-account shared signals
    const missingProj = composeAttemptRequest({
      rawBody,
      reqHeaders: incomingHeaders,
      targetHost: 'daily-cloudcode-pa.googleapis.com',
      method: 'POST',
      urlPath: '/v1internal:streamGenerateContent?alt=sse',
      accessToken: 'ya29.ACCOUNT_3_TOKEN',
      alignProjectContext: true,
      accountProjectId: undefined,
    });
    const entry2 = nativeMetadataAuditor.observe({
      urlPath: missingProj.urlPath,
      isControlPlane: false,
      incomingHeaders,
      outgoingHeaders: missingProj.headers,
      incomingBody: incomingJson,
      outgoingBodyBuffer: missingProj.payloadToSend,
      accountId: 'account-3-uuid',
      accountProjectId: undefined,
      nativeClientAccountId: 'account-1-uuid',
      transportKey: 'account:account-3-uuid',
      hasDedicatedProxy: false,
      alignProjectContext: true,
      now: 2_001_000,
    });

    expect(entry2.projectStatus).toBe('unverified_missing_account_project');
    expect(entry2.userProjectHeaderStatus).toBe('unverified_missing_account_project');

    const snapshot = nativeMetadataAuditor.getSnapshot();
    const sharedNames = snapshot.crossAccountSharedSignals.map((s) => s.signal);
    expect(sharedNames).toContain('header.x-client-data');
    expect(sharedNames).toContain('json.request.sessionId');
    expect(sharedNames).toContain('label.request.installation_id');
    expect(sharedNames).toContain('json.unknownNested.installUuid');
  });
});
