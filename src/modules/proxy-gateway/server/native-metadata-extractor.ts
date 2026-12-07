import crypto from 'node:crypto';

const EXCLUDED_CONTENT_KEYS = new Set([
  'contents',
  'messages',
  'systemInstruction',
  'system_instruction',
  'tools',
  'toolConfig',
  'tool_config',
  'safetySettings',
  'safety_settings',
]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_ID_RE = /^[0-9a-f]{16,}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SAFE_ENUM_RE = /^[A-Za-z0-9_.:/-]{1,40}$/;

export type MetadataValueShape = 'uuid' | 'hex_id' | 'email' | 'numeric' | 'enum' | 'string' | 'boolean' | 'number';

export interface MetadataFieldSummary {
  shape: MetadataValueShape;
  hash: string;
  len?: number;
  safeValue?: string | number | boolean;
}

export interface ExtractedJsonMetadata {
  topKeys: string[];
  requestKeys: string[];
  generationConfigKeys: string[];
  metadataKeys: string[];
  labelKeys: string[];
  labels: Record<string, MetadataFieldSummary>;
  extraFields: Record<string, MetadataFieldSummary>;
  systemInstructionContainsNativeEmail: boolean;
}

export function shortHash(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex').slice(0, 10);
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function looksLikeRandomToken(val: string): boolean {
  if (val.length < 16) return false;
  const hasDigits = /\d/.test(val);
  const hasLetters = /[a-zA-Z]/.test(val);
  return hasDigits && hasLetters && !val.includes(' ');
}

export function summarizeScalar(value: string | number | boolean, keyName: string): MetadataFieldSummary {
  if (typeof value === 'boolean') {
    return { shape: 'boolean', hash: shortHash(String(value)), safeValue: value };
  }
  if (typeof value === 'number') {
    return { shape: 'number', hash: shortHash(String(value)), safeValue: value };
  }
  const trimmed = value.trim();
  const hash = shortHash(trimmed);
  const lowerKey = keyName.toLowerCase();
  const isSensitiveKey = /token|secret|key|auth|cookie|email|user_?id|session|project|request_?id|install|device|machine|trace|account/.test(lowerKey);

  if (UUID_RE.test(trimmed)) return { shape: 'uuid', hash, len: trimmed.length };
  if (EMAIL_RE.test(trimmed)) return { shape: 'email', hash, len: trimmed.length };
  if (HEX_ID_RE.test(trimmed)) return { shape: 'hex_id', hash, len: trimmed.length };
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
    return isSensitiveKey
      ? { shape: 'numeric', hash, len: trimmed.length }
      : { shape: 'numeric', hash, len: trimmed.length, safeValue: trimmed };
  }
  if (!isSensitiveKey && SAFE_ENUM_RE.test(trimmed) && !looksLikeRandomToken(trimmed)) {
    return { shape: 'enum', hash, len: trimmed.length, safeValue: trimmed };
  }
  return { shape: 'string', hash, len: trimmed.length };
}

function walkMetadataObject(
  obj: Record<string, unknown>,
  prefix: string,
  depth: number,
  out: Record<string, MetadataFieldSummary>,
  skipKeys: ReadonlySet<string>,
): void {
  if (depth > 3) return;
  for (const key of Object.keys(obj).sort()) {
    if (skipKeys.has(key)) continue;
    const val = obj[key];
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
      if (typeof val === 'string' && !val.trim()) continue;
      out[path] = summarizeScalar(val, key);
    } else if (asRecord(val)) {
      walkMetadataObject(val as Record<string, unknown>, path, depth + 1, out, EXCLUDED_CONTENT_KEYS);
    } else if (Array.isArray(val)) {
      out[path] = { shape: 'string', hash: shortHash(`array:${val.length}`), len: val.length };
    }
  }
}

function checkSystemInstructionEmail(
  parsed: Record<string, unknown>,
  nativeEmail?: string | null,
): boolean {
  const email = nativeEmail?.trim().toLowerCase();
  if (!email) return false;
  const reqObj = asRecord(parsed.request);
  const sys = parsed.systemInstruction ?? parsed.system_instruction ?? reqObj?.systemInstruction ?? reqObj?.system_instruction;
  if (!sys) return false;
  try {
    return JSON.stringify(sys).toLowerCase().includes(email);
  } catch {
    return false;
  }
}

export function extractJsonMetadata(
  parsed: Record<string, unknown> | null,
  nativeClientEmail?: string | null,
): ExtractedJsonMetadata {
  if (!parsed) {
    return {
      topKeys: [],
      requestKeys: [],
      generationConfigKeys: [],
      metadataKeys: [],
      labelKeys: [],
      labels: {},
      extraFields: {},
      systemInstructionContainsNativeEmail: false,
    };
  }

  const topKeys = Object.keys(parsed).sort();
  const reqObj = asRecord(parsed.request);
  const requestKeys = reqObj ? Object.keys(reqObj).sort() : [];
  const genCfg = asRecord(reqObj?.generationConfig ?? parsed.generationConfig);
  const generationConfigKeys = genCfg ? Object.keys(genCfg).sort() : [];

  const topMeta = asRecord(parsed.metadata);
  const reqMeta = asRecord(reqObj?.metadata);
  const metadataKeys = [...new Set([...Object.keys(topMeta ?? {}), ...Object.keys(reqMeta ?? {})])].sort();

  const labels: Record<string, MetadataFieldSummary> = {};
  const collectLabels = (container: Record<string, unknown> | null, prefix: string) => {
    if (!container) return;
    for (const key of Object.keys(container).sort()) {
      const val = container[key];
      if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
        const labelPath = prefix ? `${prefix}.${key}` : key;
        labels[labelPath] = summarizeScalar(val, key);
      }
    }
  };
  collectLabels(asRecord(parsed.labels), '');
  collectLabels(asRecord(reqObj?.labels), 'request');

  const extraFields: Record<string, MetadataFieldSummary> = {};
  const topSkip = new Set([...EXCLUDED_CONTENT_KEYS, 'request', 'labels', 'generationConfig']);
  walkMetadataObject(parsed, '', 0, extraFields, topSkip);
  if (reqObj) {
    const reqSkip = new Set([...EXCLUDED_CONTENT_KEYS, 'labels', 'generationConfig']);
    walkMetadataObject(reqObj, 'request', 1, extraFields, reqSkip);
  }

  return {
    topKeys,
    requestKeys,
    generationConfigKeys,
    metadataKeys,
    labelKeys: Object.keys(labels).sort(),
    labels,
    extraFields,
    systemInstructionContainsNativeEmail: checkSystemInstructionEmail(parsed, nativeClientEmail),
  };
}
