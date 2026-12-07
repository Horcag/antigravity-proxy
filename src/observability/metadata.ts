import { CONTROL_OPERATIONS, CONTROL_REST_PATHS } from '../shared/native-operations';
import { getServerConfig } from '../server/server-config';

export function safeLabel(value: unknown, fallback = 'unknown', privateValues: string[] = []): string {
  const config = getServerConfig();
  const secrets = [...privateValues, config?.api_key, config?.admin_api_key, ...(config?.projects ?? []).map((project) => project.api_key)];
  if (typeof value === 'string' && secrets.some((secret) => secret && value.includes(secret))) return fallback;
  return typeof value === 'string' && /^[\p{L}\p{N}_. @:+-]{1,100}$/u.test(value) ? value : fallback;
}

export function observedModelIdentifier(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const model = value.replace(/^models\//, '');
  if (/^[A-Za-z0-9_.:-]{1,100}$/.test(model)) return safeLabel(model, '') || undefined;
}

export function normalizedRoute(value: unknown): string {
  const path = typeof value === 'string' ? value.split('?')[0] : '';
  if (path === '/') return '/';
  if (CONTROL_REST_PATHS.has(path)) return path;
  if (['/v1/audio/native/models', '/v1/audio/native/transcriptions', '/v1/audio/native/transcriptions/stream'].includes(path)) return path;
  if (/^\/v1internal:(?:streamGenerateContent|generateContent|countTokens|predict|streamRawPredict|recordTrajectoryAnalytics|writeTrajectoryAcls|recordCodeAssistMetrics|recordClientEvent|recordSmartchoicesFeedback)$/.test(path)) return path;
  const operation = /^\/v1internal:([A-Za-z][A-Za-z0-9]{0,63})$/.exec(path)?.[1];
  // Keep bounded RPC method names, never queries, resource IDs or arbitrary paths.
  if (operation && safeLabel(operation, '')) return path;
  const rpc = /^\/(google\.[A-Za-z][A-Za-z0-9_.]{1,100}Service)\/([A-Z][A-Za-z0-9]{0,63})$/.exec(path);
  if (rpc && safeLabel(rpc[1], '') && safeLabel(rpc[2], '')) return path;
  if (path === '/google.gca.aicode.v1alpha.PredictionService/BidiGenerateContent') return path;
  if (/^\/(?:v1|v1beta)\/models\/[^/]+:(?:streamGenerateContent|generateContent)$/.test(path)) return '/v1beta/models/:model:generateContent';
  return ['/v1beta/models', '/v1internal/models', '/v1/chat/completions', '/v1/messages', '/v1/responses', '/v1/models', '/v1/audio/transcriptions', '/v1/audio/translations', '/v1/audio/speech'].includes(path) ? path : 'other';
}

export function nullableCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function errorCategory(status: number): string | null {
  if (status === 499) return 'client_cancelled';
  if (status === 401 || status === 403) return 'authentication';
  if (status === 429) return 'rate_limited';
  if (status === 408 || status === 504) return 'timeout';
  if (status >= 500) return 'upstream_error';
  return status >= 400 ? 'request_error' : null;
}

/** Classification uses only saved protocol route metadata; old opaque records stay unknown. */
export function requestMetadata(route: string, protocol: string, accountId: string | null) {
  const operation = /^\/v1internal:([A-Za-z][A-Za-z0-9]{0,63})$/.exec(route)?.[1];
  const control = Boolean((operation && CONTROL_OPERATIONS.has(operation)) || CONTROL_REST_PATHS.has(route));
  const service = control || /:(?:loadModel|rewriteUri|recordTrajectoryAnalytics|writeTrajectoryAcls|recordCodeAssistMetrics|recordClientEvent|recordSmartchoicesFeedback)$/.test(route) || ['/v1/models', '/v1beta/models', '/v1internal/models'].includes(route);
  const nativeInference = /:(?:streamGenerateContent|generateContent|countTokens|predict|streamRawPredict|completeCode|generateChat|streamGenerateChat|generateCode|transformCode|searchSnippets)$/.test(route);
  const unrecognizedRpc = route.startsWith('/v1internal:') && !nativeInference
    || route.startsWith('/google.') && !route.endsWith('/BidiGenerateContent');
  return {
    request_kind: route === '/' ? 'probe' as const : service ? 'service' as const : route === 'other' || unrecognizedRpc ? 'unknown' as const : 'inference' as const,
    authorization_source: accountId ? 'pool' as const : protocol === 'connect' && control ? 'client' as const : 'unknown' as const,
  };
}
