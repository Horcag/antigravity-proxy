import * as zlib from 'node:zlib';
import type { IncomingHttpHeaders } from 'node:http';

export type FailureCategory =
  | 'quota' | 'authentication' | 'permission-denied' | 'model-capability'
  | 'project-context' | 'invalid-request' | 'ambiguous-invalid-argument'
  | 'transient' | 'unknown';

export interface FailureEvidence {
  category: FailureCategory;
  confidence: 'explicit' | 'heuristic' | 'unknown';
  source: 'http' | 'json' | 'grpc' | 'sse';
  httpStatus?: number;
  rpcStatus?: string;
  ruleId: string;
  safeMessage: string;
  isQuota: boolean;
  rawErrorText?: string;
  validationUrl?: string;
}

export interface ClassifyFailureOptions {
  statusCode: number;
  headers: IncomingHttpHeaders | Record<string, string | string[] | undefined>;
  bufferedBody?: Buffer;
  errorText?: string;
  modelName?: string;
  urlPath?: string;
  source?: 'http' | 'json' | 'grpc' | 'sse';
}

export interface DecodedErrorBody {
  text: string;
  truncated: boolean;
  decodeError: boolean;
}

export function safeDecodeErrorBody(
  bufferedBody: Buffer | undefined,
  contentEncoding?: string | string[],
): DecodedErrorBody {
  if (!bufferedBody || bufferedBody.length === 0) return { text: '', truncated: false, decodeError: false };
  const enc = (Array.isArray(contentEncoding) ? contentEncoding[0] : contentEncoding || '').toLowerCase();
  const maxOutputLength = 65536;
  try {
    let decompressed: Buffer;
    if (enc.includes('gzip')) decompressed = zlib.gunzipSync(bufferedBody, { maxOutputLength });
    else if (enc.includes('deflate')) decompressed = zlib.inflateSync(bufferedBody, { maxOutputLength });
    else if (enc.includes('br')) decompressed = zlib.brotliDecompressSync(bufferedBody, { maxOutputLength });
    else {
      if (bufferedBody.length > maxOutputLength) return { text: bufferedBody.subarray(0, maxOutputLength).toString('utf-8'), truncated: true, decodeError: false };
      return { text: bufferedBody.toString('utf-8'), truncated: false, decodeError: false };
    }
    return { text: decompressed.toString('utf-8'), truncated: decompressed.length >= maxOutputLength, decodeError: false };
  } catch {
    return { text: '', truncated: false, decodeError: true };
  }
}

const VALID_REASON_CODE = /^[a-zA-Z0-9_.:-]{1,64}$/;

export function safeDecodeGrpcMessage(raw: string): string {
  try { return decodeURIComponent(raw); } catch { return raw; }
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function buildSafeErrorMessage(
  category: FailureCategory,
  ruleId: string,
  rpcStatus?: string,
  httpStatus?: number,
  sanitizedDetail?: string,
): string {
  const code = rpcStatus || (httpStatus ? `HTTP_${httpStatus}` : 'UNKNOWN');
  if (sanitizedDetail && VALID_REASON_CODE.test(sanitizedDetail.trim())) {
    return `[${ruleId}] ${category.toUpperCase()} (${code}): ${sanitizedDetail.trim()}`;
  }
  return `[${ruleId}] ${category.toUpperCase()} (${code})`;
}

const INELIGIBLE_ACCOUNT_REASONS = new Set([
  'RESTRICTED_AGE', 'NON_USER_ACCOUNT', 'DASHER_USER', 'BYOID_USER', 'RESTRICTED_DASHER_USER', 'UNSUPPORTED_TIER',
]);

export function toSafeGoogleValidationUrl(candidate: unknown): string | undefined {
  if (typeof candidate !== 'string') return undefined;
  const trimmed = candidate.trim();
  if (!trimmed || trimmed.length > 2048) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return undefined;
    const host = parsed.hostname.toLowerCase();
    if (host === 'google.com' || host.endsWith('.google.com') || host === 'antigravity.google' || host === 'g.co') {
      return parsed.toString();
    }
  } catch { /* ignore invalid URLs */ }
  return undefined;
}

export function extractSafeGoogleValidationUrl(text: string): string | undefined {
  for (const match of text.matchAll(/https:\/\/[^\s"'<>\\]+/g)) {
    const cleaned = match[0].replace(/[.,);\]}]+$/, '');
    const safe = toSafeGoogleValidationUrl(cleaned);
    if (safe) return safe;
  }
  return undefined;
}

function makeEvidence(
  cat: FailureCategory,
  rule: string,
  src: 'http' | 'json' | 'grpc' | 'sse',
  code: number,
  rpc: string,
  msg: string,
  raw: string,
  isQuota = false,
  conf: 'explicit' | 'heuristic' | 'unknown' = 'explicit',
  validationUrl?: string,
): FailureEvidence {
  return {
    category: cat, confidence: conf, source: src, httpStatus: code, rpcStatus: rpc,
    ruleId: rule, safeMessage: msg, isQuota, rawErrorText: raw,
    ...(validationUrl ? { validationUrl } : {}),
  };
}

export function classifyUpstreamFailure(options: ClassifyFailureOptions): FailureEvidence {
  const { headers, bufferedBody, errorText: explicitErrorText, modelName, urlPath, source = 'http' } = options;
  let { statusCode } = options;

  let errorText = explicitErrorText;
  let decodeError = false;
  if (errorText === undefined) {
    const decoded = safeDecodeErrorBody(bufferedBody, headers['content-encoding']);
    errorText = decoded.text;
    decodeError = decoded.decodeError;
  }
  if ((!errorText || !errorText.trim()) && headers['grpc-message']) {
    const gm = headers['grpc-message'];
    const rawGm = Array.isArray(gm) ? gm.join(', ') : String(gm);
    errorText = safeDecodeGrpcMessage(rawGm);
  }

  let errorMessage = errorText;
  let rpcStatus: string | undefined;
  let errorInfoReason: string | undefined;
  let errorInfoDomain: string | undefined;
  let validationUrl: string | undefined;
  let hasFieldViolations = false;
  let hasQuotaViolations = false;
  let isValidJson = false;
  try {
    const trimmed = errorText.trim();
    const jsonCandidate = trimmed.startsWith('data:') ? trimmed.slice(5).trim() : trimmed;
    if (jsonCandidate.startsWith('{') || jsonCandidate.startsWith('[')) {
      const parsed = JSON.parse(jsonCandidate);
      isValidJson = true;
      if (parsed?.error && typeof parsed.error === 'object') {
        if (typeof parsed.error.message === 'string') errorMessage = parsed.error.message;
        if (typeof parsed.error.status === 'string') rpcStatus = parsed.error.status;
        if (typeof parsed.error.code === 'number' && statusCode < 400) statusCode = parsed.error.code;
        if (Array.isArray(parsed.error.details)) {
          for (const d of parsed.error.details) {
            const type = d['@type'] || '';
            if (type.includes('ErrorInfo')) {
              errorInfoReason = d.reason;
              errorInfoDomain = d.domain;
              const meta = d.metadata && typeof d.metadata === 'object' ? d.metadata as Record<string, unknown> : undefined;
              validationUrl = validationUrl ?? toSafeGoogleValidationUrl(
                meta?.validation_url ?? meta?.validationUrl ?? meta?.verification_url ?? meta?.appeal_url ?? meta?.url,
              );
            } else if (type.includes('Help') && Array.isArray(d.links)) {
              for (const link of d.links) {
                validationUrl = validationUrl ?? toSafeGoogleValidationUrl(link?.url);
              }
            } else if (type.includes('BadRequest')) {
              if (Array.isArray(d.fieldViolations) && d.fieldViolations.length > 0) hasFieldViolations = true;
            } else if (type.includes('QuotaFailure')) hasQuotaViolations = true;
          }
        }
      }
    }
  } catch { /* Non-JSON or incomplete body */ }

  const lowerText = errorText.toLowerCase();

  const grpcHeader = headers['grpc-status'];
  // Явный запрет аккаунта имеет приоритет над project/quota details.
  const isTosViolation =
    errorInfoReason === 'TOS_VIOLATION' ||
    ((statusCode === 403 || rpcStatus === 'PERMISSION_DENIED' || String(grpcHeader) === '7') && (
      lowerText.includes('tos_violation') ||
      errorMessage.trim().toLowerCase() === 'violation of terms of service' ||
      lowerText.includes('service has been disabled in this account for violation of terms of service')
    ));
  if (isTosViolation) {
    statusCode = 403;
    const rpc = rpcStatus || 'PERMISSION_DENIED';
    const fallbackUrl = validationUrl ?? extractSafeGoogleValidationUrl(errorText);
    return makeEvidence('permission-denied', 'google.tos.violation', source, statusCode, rpc,
      buildSafeErrorMessage('permission-denied', 'google.tos.violation', rpc, statusCode, 'TOS_VIOLATION'), errorText, false, 'explicit', fallbackUrl);
  }

  const isValidationRequired =
    errorInfoReason === 'VALIDATION_REQUIRED' ||
    ((statusCode === 403 || rpcStatus === 'PERMISSION_DENIED' || String(grpcHeader) === '7') &&
      lowerText.includes('validation_required'));
  if (isValidationRequired) {
    statusCode = 403;
    const rpc = rpcStatus || 'PERMISSION_DENIED';
    const fallbackUrl = validationUrl ?? extractSafeGoogleValidationUrl(errorText);
    return makeEvidence('permission-denied', 'google.account.validation-required', source, statusCode, rpc,
      buildSafeErrorMessage('permission-denied', 'google.account.validation-required', rpc, statusCode, 'VALIDATION_REQUIRED'),
      errorText, false, 'explicit', fallbackUrl);
  }

  if (errorInfoReason && INELIGIBLE_ACCOUNT_REASONS.has(errorInfoReason)) {
    const rpc = rpcStatus || 'PERMISSION_DENIED';
    const fallbackUrl = validationUrl ?? extractSafeGoogleValidationUrl(errorText);
    return makeEvidence('permission-denied', 'google.account.ineligible', source, statusCode >= 400 ? statusCode : 403, rpc,
      buildSafeErrorMessage('permission-denied', 'google.account.ineligible', rpc, statusCode >= 400 ? statusCode : 403, errorInfoReason),
      errorText, false, 'explicit', fallbackUrl);
  }

  const isModelInferencePath = !urlPath || /generateContent|streamGenerateContent|countTokens|embedContent|models\//i.test(urlPath);
  const isGenericEntityNotFound =
    /^requested entity was not found\.?$/i.test(errorMessage.trim()) ||
    /"message"\s*:\s*"requested entity was not found\.?"/i.test(errorText);

  // 1. gRPC status header / trailers
  if (grpcHeader !== undefined && String(grpcHeader) !== '0') {
    const code = String(grpcHeader);
    if (code === '3') {
      const isInvalid = hasFieldViolations ||
        /field.*violation|syntax.*error|malformed json|unexpected token|missing.*field|field.*missing|missing.*required|required.*field/i.test(errorText) ||
        /thought.*signature|signature.*required|image.*corrupt|unsupported.*mime|image.*decode|failed to decode image/i.test(errorText) ||
        /file.*resource.*not found|cachedcontent.*not found|resource '?(?:files|cachedcontents)\//i.test(errorText);
      const cat = isInvalid ? 'invalid-request' : 'ambiguous-invalid-argument';
      const rule = isInvalid ? 'google.grpc.bad-request' : 'google.grpc.invalid-argument';
      return makeEvidence(cat, rule, 'grpc', 400, 'INVALID_ARGUMENT', buildSafeErrorMessage(cat, rule, 'INVALID_ARGUMENT', 400, errorInfoReason), errorText, false, isInvalid ? 'explicit' : 'unknown');
    }
    if (code === '5') {
      const isResourceNotFound = /file.*resource.*not found|cachedcontent.*not found|resource '?(?:files|cachedcontents)\/|file.*not found|cachedcontent/i.test(errorText);
      if (isResourceNotFound) {
        return makeEvidence('invalid-request', 'google.grpc.not-found.resource', 'grpc', 404, 'NOT_FOUND', buildSafeErrorMessage('invalid-request', 'google.grpc.not-found.resource', 'NOT_FOUND', 404, errorInfoReason), errorText, false, 'explicit');
      }
      const escapedModel = modelName ? escapeRegExp(modelName) : '';
      const mentionsModel = errorInfoReason === 'MODEL_NOT_FOUND' || errorInfoReason === 'MODEL_DEPRECATED' || /models\//i.test(errorText) ||
        /model.*not found|unsupported model|model not supported|model does not exist/i.test(errorText) ||
        (Boolean(escapedModel) && (new RegExp(`models/${escapedModel}`, 'i').test(errorText) || new RegExp(`model ['"]?${escapedModel}['"]?`, 'i').test(errorText)));
      if (mentionsModel || (Boolean(escapedModel) && isModelInferencePath && isGenericEntityNotFound)) {
        return makeEvidence('model-capability', 'google.grpc.not-found', 'grpc', 404, 'NOT_FOUND', buildSafeErrorMessage('model-capability', 'google.grpc.not-found', 'NOT_FOUND', 404, errorInfoReason || modelName), errorText, false, mentionsModel ? 'explicit' : 'heuristic');
      }
      return makeEvidence('invalid-request', 'google.grpc.not-found', 'grpc', 404, 'NOT_FOUND', buildSafeErrorMessage('invalid-request', 'google.grpc.not-found', 'NOT_FOUND', 404, errorInfoReason), errorText, false, 'unknown');
    }
    if (code === '7') {
      const isProjectEvidence = lowerText.includes('x-goog-user-project') || lowerText.includes('serviceusage.services.use') ||
        lowerText.includes('quota project') || lowerText.includes('consumer project') || lowerText.includes('caller project') ||
        lowerText.includes('permission to use this quota project') || lowerText.includes('permission to use quota project') ||
        errorInfoDomain === 'serviceusage.googleapis.com' || errorInfoReason === 'USER_PROJECT_DENIED' || errorInfoReason === 'CONSUMER_INVALID' || errorInfoReason === 'SERVICE_DISABLED';
      if (isProjectEvidence) {
        return makeEvidence('project-context', 'google.grpc.permission-denied', 'grpc', 403, 'PERMISSION_DENIED', buildSafeErrorMessage('project-context', 'google.grpc.permission-denied', 'PERMISSION_DENIED', 403, errorInfoReason), errorText, false, 'explicit');
      }
      return makeEvidence('permission-denied', 'google.grpc.permission-denied', 'grpc', 403, 'PERMISSION_DENIED', buildSafeErrorMessage('permission-denied', 'google.grpc.permission-denied', 'PERMISSION_DENIED', 403, errorInfoReason), errorText, false, 'explicit');
    }
    if (code === '8') {
      return makeEvidence('quota', 'google.grpc.resource-exhausted', 'grpc', 429, 'RESOURCE_EXHAUSTED',
        buildSafeErrorMessage('quota', 'google.grpc.resource-exhausted', 'RESOURCE_EXHAUSTED', 429, errorInfoReason), errorText, true);
    }
    if (code === '9') {
      const isLoc = /location.*not.*supported/i.test(lowerText) || lowerText.includes('user location is not supported');
      const rule = isLoc ? 'google.location.unsupported-location' : 'google.grpc.failed-precondition';
      return makeEvidence('permission-denied', rule, 'grpc', 400, 'FAILED_PRECONDITION',
        buildSafeErrorMessage('permission-denied', rule, 'FAILED_PRECONDITION', 400, errorInfoReason), errorText, false, 'explicit');
    }
    if (code === '14') {
      return makeEvidence('transient', 'google.grpc.unavailable', 'grpc', 503, 'UNAVAILABLE',
        buildSafeErrorMessage('transient', 'google.grpc.unavailable', 'UNAVAILABLE', 503, errorInfoReason), errorText, false);
    }
    if (code === '16') {
      return makeEvidence('authentication', 'google.grpc.unauthenticated', 'grpc', 401, 'UNAUTHENTICATED',
        buildSafeErrorMessage('authentication', 'google.grpc.unauthenticated', 'UNAUTHENTICATED', 401, errorInfoReason), errorText, false);
    }
  }

  // 2. Structured AIP-193 details
  if (hasQuotaViolations || errorInfoReason === 'RATE_LIMIT_EXCEEDED' || errorInfoReason === 'RESOURCE_EXHAUSTED') {
    const rpc = rpcStatus || 'RESOURCE_EXHAUSTED';
    return makeEvidence('quota', 'google.aip193.quota-failure', source, statusCode, rpc,
      buildSafeErrorMessage('quota', 'google.aip193.quota-failure', rpc, statusCode, errorInfoReason), errorText, true);
  }
  if (errorInfoDomain === 'serviceusage.googleapis.com' || errorInfoReason === 'CONSUMER_INVALID' ||
      errorInfoReason === 'SERVICE_DISABLED' || errorInfoReason === 'USER_PROJECT_DENIED') {
    const rpc = rpcStatus || 'PERMISSION_DENIED';
    return makeEvidence('project-context', 'google.aip193.project-context', source, statusCode, rpc,
      buildSafeErrorMessage('project-context', 'google.aip193.project-context', rpc, statusCode, errorInfoReason), errorText, false);
  }
  if (hasFieldViolations) {
    const rpc = rpcStatus || 'INVALID_ARGUMENT';
    return makeEvidence('invalid-request', 'google.aip193.bad-request', source, statusCode, rpc,
      buildSafeErrorMessage('invalid-request', 'google.aip193.bad-request', rpc, statusCode, errorInfoReason), errorText, false);
  }
  if (errorInfoReason === 'MODEL_NOT_FOUND' || errorInfoReason === 'MODEL_DEPRECATED') {
    const rpc = rpcStatus || 'NOT_FOUND';
    return makeEvidence('model-capability', 'google.aip193.model-not-found', source, statusCode, rpc,
      buildSafeErrorMessage('model-capability', 'google.aip193.model-not-found', rpc, statusCode, errorInfoReason || modelName), errorText, false);
  }

  // 3. Invalid Request (Evaluated BEFORE model check & quota check)
  const isInvalidRequest =
    statusCode === 413 ||
    /thought.*signature|signature.*required/i.test(errorText) ||
    /image.*corrupt|unsupported.*mime|image.*decode|failed to decode image/i.test(errorText) ||
    /file.*resource.*not found|cachedcontent.*not found|resource '?(?:files|cachedcontents)\//i.test(errorText) ||
    (rpcStatus === 'INVALID_ARGUMENT' && /field.*violation|syntax.*error|malformed json|unexpected token/i.test(errorText));
  if (isInvalidRequest) {
    const rpc = rpcStatus || 'INVALID_ARGUMENT';
    return makeEvidence('invalid-request', 'google.request.invalid', source, statusCode, rpc,
      buildSafeErrorMessage('invalid-request', 'google.request.invalid', rpc, statusCode, errorInfoReason), errorText, false);
  }

  // 4. Project Context Failure (Evaluated BEFORE quota check)
  const isProject =
    (statusCode === 400 || statusCode === 403 || rpcStatus === 'PERMISSION_DENIED') && (
      lowerText.includes('x-goog-user-project') ||
      lowerText.includes('serviceusage.services.use') ||
      lowerText.includes('quota project') ||
      lowerText.includes('consumer project') ||
      lowerText.includes('caller project') ||
      lowerText.includes('permission to use this quota project') ||
      ((statusCode === 403 || rpcStatus === 'PERMISSION_DENIED') && lowerText.includes('project'))
    );
  if (isProject) {
    const rpc = rpcStatus || 'PERMISSION_DENIED';
    return makeEvidence('project-context', 'google.project.context-rejected', source, statusCode, rpc,
      buildSafeErrorMessage('project-context', 'google.project.context-rejected', rpc, statusCode, errorInfoReason), errorText, false);
  }

  // 5. Quota / Rate limit (Excludes quota project permission denial)
  const isQuota =
    statusCode === 429 ||
    rpcStatus === 'RESOURCE_EXHAUSTED' ||
    lowerText.includes('individual quota reached') ||
    lowerText.includes('quota reached') ||
    lowerText.includes('baseline quota') ||
    lowerText.includes('credit overages') ||
    lowerText.includes('exhausted your quota') ||
    lowerText.includes('quota exceeded') ||
    ((statusCode === 403 || source === 'sse' || source === 'json') && (
      lowerText.includes('resource_exhausted') ||
      lowerText.includes('rate limit') ||
      lowerText.includes('credit') ||
      lowerText.includes('quota')
    ));
  if (isQuota) {
    const rpc = rpcStatus || 'RESOURCE_EXHAUSTED';
    const finalStatus = statusCode === 200 || !statusCode ? 429 : statusCode;
    return makeEvidence('quota', 'google.quota.exhausted', source, finalStatus, rpc,
      buildSafeErrorMessage('quota', 'google.quota.exhausted', rpc, finalStatus, errorInfoReason), errorText, true);
  }

  // 6. Model Capability / Incompatibility (Explicit model identification only)
  const escapedModel = modelName ? escapeRegExp(modelName) : '';
  const isModelIncompatible =
    Boolean(escapedModel) &&
    (statusCode === 400 || statusCode === 404) &&
    (
      new RegExp(`models/${escapedModel}.*(?:not found|is not supported|does not exist)`, 'i').test(errorText) ||
      new RegExp(`model ['"]?${escapedModel}['"]?.*(?:not found|is not supported|does not exist)`, 'i').test(errorText) ||
      /unsupported model|model not supported|model does not exist/i.test(errorText) ||
      (statusCode === 404 && /model.*not found/i.test(errorText)) ||
      (statusCode === 404 && (!rpcStatus || rpcStatus === 'NOT_FOUND') && isModelInferencePath && isGenericEntityNotFound)
    );
  if (isModelIncompatible) {
    const rpc = rpcStatus || 'NOT_FOUND';
    return makeEvidence('model-capability', 'google.model.incompatible', source, statusCode, rpc,
      buildSafeErrorMessage('model-capability', 'google.model.incompatible', rpc, statusCode, modelName), errorText, false, 'heuristic');
  }

  // 7. Authentication Failure
  const isAuth =
    statusCode === 401 ||
    (statusCode === 403 && (
      rpcStatus === 'UNAUTHENTICATED' ||
      lowerText.includes('unauthenticated') ||
      lowerText.includes('invalid credential') ||
      lowerText.includes('token expired') ||
      lowerText.includes('invalid_grant')
    ));
  if (isAuth) {
    const rpc = rpcStatus || 'UNAUTHENTICATED';
    return makeEvidence('authentication', 'google.auth.invalid-credentials', source, statusCode, rpc,
      buildSafeErrorMessage('authentication', 'google.auth.invalid-credentials', rpc, statusCode, errorInfoReason), errorText, false);
  }

  // 9. Location / Precondition / Permission Denied
  const isLocation = errorInfoReason === 'LOCATION_NOT_SUPPORTED' ||
    ((rpcStatus === 'FAILED_PRECONDITION' || statusCode === 400) &&
      (lowerText.includes('location is not supported') || lowerText.includes('user location is not supported') || /location.*not.*supported/i.test(errorText)));
  if (isLocation) {
    const rpc = rpcStatus || 'FAILED_PRECONDITION';
    return makeEvidence('permission-denied', 'google.location.unsupported-location', source, statusCode, rpc,
      buildSafeErrorMessage('permission-denied', 'google.location.unsupported-location', rpc, statusCode, errorInfoReason), errorText, false);
  }
  if (statusCode === 403 || rpcStatus === 'PERMISSION_DENIED') {
    const rpc = rpcStatus || 'PERMISSION_DENIED';
    return makeEvidence('permission-denied', 'google.permission.denied', source, statusCode, rpc,
      buildSafeErrorMessage('permission-denied', 'google.permission.denied', rpc, statusCode, errorInfoReason), errorText, false);
  }
  if (rpcStatus === 'FAILED_PRECONDITION') {
    return makeEvidence('invalid-request', 'google.precondition.failed', source, statusCode, 'FAILED_PRECONDITION',
      buildSafeErrorMessage('invalid-request', 'google.precondition.failed', 'FAILED_PRECONDITION', statusCode, errorInfoReason), errorText, false);
  }

  // 9. Ambiguous 400 INVALID_ARGUMENT vs other 400 invalid-request
  if (statusCode === 400 && !decodeError) {
    const isAmbiguous = (isValidJson || !errorText.trim()) && (!rpcStatus || rpcStatus === 'INVALID_ARGUMENT');
    const rpc = rpcStatus || 'INVALID_ARGUMENT';
    const cat = isAmbiguous ? 'ambiguous-invalid-argument' : 'invalid-request';
    const rule = isAmbiguous ? 'google.generic.invalid-argument' : 'google.request.invalid-400';
    return makeEvidence(cat, rule, source, statusCode, rpc,
      buildSafeErrorMessage(cat, rule, rpc, statusCode, isAmbiguous ? undefined : errorInfoReason), errorText, false, isAmbiguous ? 'unknown' : 'explicit');
  }

  // 9. Transient / Network / Decoding error
  if (statusCode === 503 || statusCode === 504 || statusCode === 408 || rpcStatus === 'UNAVAILABLE' || decodeError) {
    const rpc = rpcStatus || 'UNAVAILABLE';
    const rule = decodeError ? 'google.transient.decode-error' : 'google.transient.unavailable';
    return makeEvidence('transient', rule, source, statusCode, rpc,
      buildSafeErrorMessage('transient', rule, rpc, statusCode), errorText, false, decodeError ? 'unknown' : 'explicit');
  }

  // 10. Fallback
  return makeEvidence('unknown', 'google.unknown.error', source, statusCode, rpcStatus || 'UNKNOWN',
    buildSafeErrorMessage('unknown', 'google.unknown.error', rpcStatus, statusCode), errorText, false, 'unknown');
}
