import type {
  CloudQuotaBucket,
  CloudQuotaData,
  CloudQuotaGroup,
  CloudQuotaModelInfo,
} from '@/modules/cloud-account/types';
import type { QuotaProjectionEndpointKind } from './cloudcode-quota-projection';
import type { AccountLeaseTokenData } from './account-lease-token-types';

export type PassiveNativeQuotaObserver = (
  endpointKind: QuotaProjectionEndpointKind,
  rawPayload: Record<string, unknown>,
  authorizationHeader?: string,
) => void;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function extractBearerToken(authorizationHeader?: string | string[]): string | null {
  const header = Array.isArray(authorizationHeader) ? authorizationHeader[0] : authorizationHeader;
  if (!header) return null;
  const match = /^bearer\s+(.+)$/i.exec(header.trim());
  const token = match?.[1]?.trim();
  return token || null;
}

export function extractPassiveQuotaUpdate(
  endpointKind: QuotaProjectionEndpointKind,
  rawPayload: Record<string, unknown>,
  existingQuota?: CloudQuotaData,
): CloudQuotaData | null {
  if (endpointKind === 'fetchAvailableModels') {
    const modelsRaw = asRecord(rawPayload.models);
    if (!modelsRaw) return null;
    const models: Record<string, CloudQuotaModelInfo> = {};
    for (const [modelId, rawInfo] of Object.entries(modelsRaw)) {
      const info = asRecord(rawInfo);
      const quotaInfo = asRecord(info?.quotaInfo);
      if (!quotaInfo) continue;
      const frac = typeof quotaInfo.remainingFraction === 'number' && Number.isFinite(quotaInfo.remainingFraction)
        ? Math.min(1, Math.max(0, quotaInfo.remainingFraction))
        : 0;
      const resetTime = typeof quotaInfo.resetTime === 'string' ? quotaInfo.resetTime : '';
      models[modelId] = {
        percentage: Math.round(frac * 100),
        remaining_fraction: frac,
        resetTime,
      };
    }
    if (Object.keys(models).length === 0) return null;
    return {
      ...(existingQuota ?? {}),
      models,
      is_forbidden: false,
      last_successful_refresh_at: Date.now(),
    };
  }

  if (endpointKind === 'retrieveUserQuotaSummary') {
    const groupsRaw = Array.isArray(rawPayload.groups) ? rawPayload.groups : null;
    if (!groupsRaw) return null;
    const quotaGroups: CloudQuotaGroup[] = [];
    for (const entry of groupsRaw) {
      const group = asRecord(entry);
      const displayName = typeof group?.displayName === 'string' ? group.displayName.trim() : '';
      const bucketsRaw = Array.isArray(group?.buckets) ? group.buckets : [];
      if (!displayName || bucketsRaw.length === 0) continue;
      const buckets: CloudQuotaBucket[] = bucketsRaw
        .map((item) => asRecord(item))
        .filter((b): b is Record<string, unknown> => b !== null)
        .map((b) => {
          const frac = typeof b.remainingFraction === 'number' && Number.isFinite(b.remainingFraction)
            ? Math.min(1, Math.max(0, b.remainingFraction))
            : 0;
          return {
            bucket_id: typeof b.bucketId === 'string' ? b.bucketId : '',
            window: typeof b.window === 'string' ? b.window : '',
            remaining_fraction: frac,
            reset_time: typeof b.resetTime === 'string' ? b.resetTime : '',
            ...(typeof b.displayName === 'string' ? { display_name: b.displayName } : {}),
            ...(typeof b.description === 'string' ? { description: b.description } : {}),
          };
        });
      if (buckets.length > 0) {
        quotaGroups.push({
          display_name: displayName,
          ...(typeof group?.description === 'string' ? { description: group.description } : {}),
          buckets,
        });
      }
    }
    if (quotaGroups.length === 0) return null;
    return {
      ...(existingQuota ?? { models: {} }),
      models: existingQuota?.models ?? {},
      quota_groups: quotaGroups,
      is_forbidden: false,
      last_successful_refresh_at: Date.now(),
    };
  }

  return null;
}

export function findAccountIdByAccessToken(
  tokenCache: Map<string, AccountLeaseTokenData>,
  accessToken: string,
): string | null {
  for (const [accountId, tokenData] of tokenCache.entries()) {
    if (tokenData.access_token === accessToken) {
      return accountId;
    }
  }
  return null;
}
