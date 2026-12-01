import { DEFAULT_PROXY_CONFIG, ProxyConfigSchema, type ProxyConfig } from '../types';

function fileProxy(config: Record<string, unknown>): Record<string, unknown> {
  return config.proxy !== null && typeof config.proxy === 'object' && !Array.isArray(config.proxy)
    ? config.proxy as Record<string, unknown> : {};
}
function parseEnvBoolean(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  return undefined;
}

/** Environment overrides affect effective configuration, without becoming persisted edits. */
export function effectiveProxyConfig(config: Record<string, unknown>): ProxyConfig {
  const proxy = fileProxy(config);
  const envHttpApiEnabled = parseEnvBoolean(process.env.AG_PROXY_HTTP_API_ENABLED);
  const envNativeSessionPinning = parseEnvBoolean(process.env.AG_PROXY_NATIVE_SESSION_PINNING);
  const envNativeAlignProject = parseEnvBoolean(process.env.AG_PROXY_NATIVE_ALIGN_PROJECT_CONTEXT);
  return ProxyConfigSchema.parse({
    ...DEFAULT_PROXY_CONFIG,
    ...proxy,
    host: process.env.AG_PROXY_HOST ?? proxy.host,
    port: process.env.AG_PROXY_PORT ? Number(process.env.AG_PROXY_PORT) : proxy.port,
    api_key: process.env.AG_PROXY_API_KEY ?? proxy.api_key,
    admin_api_key: process.env.AG_PROXY_ADMIN_API_KEY ?? proxy.admin_api_key,
    ...(envHttpApiEnabled !== undefined ? { http_api_enabled: envHttpApiEnabled } : {}),
    ...(envNativeSessionPinning !== undefined ? { native_session_pinning: envNativeSessionPinning } : {}),
    ...(envNativeAlignProject !== undefined ? { native_align_project_context: envNativeAlignProject } : {}),
  });
}
export function transformProxyConfig(config: Record<string, unknown>, update: (current: ProxyConfig) => Partial<ProxyConfig>): Record<string, unknown> {
  const current = effectiveProxyConfig(config);
  const patch = update(current);
  ProxyConfigSchema.parse({ ...current, ...patch });
  return { ...config, proxy: { ...fileProxy(config), ...patch } };
}
