import type { IncomingHttpHeaders } from 'node:http';
import { getServerConfig } from '../../../server/server-config';

type ForwardedHeaders = Record<string, string | string[]>;

export function copyEndToEndHeaders(headers: IncomingHttpHeaders): ForwardedHeaders {
  const hopByHop = new Set([
    'connection', 'proxy-connection', 'proxy-authorization', 'proxy-authenticate',
    'transfer-encoding', 'te', 'trailer', 'keep-alive', 'upgrade',
  ]);
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== 'connection') continue;
    for (const field of Array.isArray(value) ? value : [value || '']) {
      for (const name of field.split(',')) hopByHop.add(name.trim().toLowerCase());
    }
  }
  const forwarded = new Map<string, string | string[]>();
  for (const [key, value] of Object.entries(headers)) {
    const name = key.toLowerCase();
    if (!name.startsWith(':') && !hopByHop.has(name) && value !== undefined) {
      forwarded.set(name, Array.isArray(value) ? [...value] : value);
    }
  }
  return Object.fromEntries(forwarded);
}

function removeConsoleCookie(value: string): string | undefined {
  // The admin console sets ag_console in ConsoleSessionService.
  const cookies = value.split(';');
  const retained = cookies.filter((cookie) => !/^\s*ag_console\s*=/.test(cookie));
  if (retained.length === cookies.length) return value;
  return retained.map((cookie) => cookie.trim()).filter(Boolean).join('; ') || undefined;
}

export function sanitizeNativeRequestHeaders(headers: ForwardedHeaders): void {
  const config = getServerConfig();
  // A disabled project's key is still private.
  const localKeys = new Set([
    config?.api_key, config?.admin_api_key, ...(config?.projects ?? []).map((project) => project.api_key),
  ].map((key) => key?.trim() ?? '').filter(Boolean));
  const keyFieldWidths = new Set([...localKeys].map((key) => key.split(',').length));

  for (const [name, value] of Object.entries(headers)) {
    if (name.startsWith('x-ag-proxy-') || name === 'x-csrf-token') {
      delete headers[name];
      continue;
    }
    if (!['authorization', 'x-api-key', 'x-goog-api-key', 'cookie'].includes(name)) continue;

    const sanitize = (field: string): string | undefined => {
      if (name === 'cookie') return removeConsoleCookie(field);
      const isLocal = (part: string) => {
        const token = name === 'authorization' ? /^bearer\s+(.+)$/i.exec(part.trim())?.[1] : part.trim();
        return token !== undefined && localKeys.has(token);
      };
      if (isLocal(field)) return undefined;
      // Node can join repeated headers, and configured keys can contain literal commas.
      const parts = field.split(',');
      for (const width of keyFieldWidths) {
        for (let start = 0; start + width <= parts.length; start++) {
          if (isLocal(parts.slice(start, start + width).join(','))) return undefined;
        }
      }
      return field;
    };
    if (Array.isArray(value)) {
      const retained = value.map(sanitize).filter((field) => field !== undefined);
      if (retained.length > 0) headers[name] = retained;
      else delete headers[name];
    } else {
      const retained = sanitize(value);
      if (retained === undefined) delete headers[name];
      else headers[name] = retained;
    }
  }
}
