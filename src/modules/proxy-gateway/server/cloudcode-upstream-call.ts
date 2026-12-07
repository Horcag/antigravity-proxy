import type http from 'node:http';
import { openUpstreamHttpsRequest, type UpstreamHttpsRequestOptions } from './go-upstream-transport';

export interface UpstreamCallResult {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  bodyStream: http.IncomingMessage;
  bufferedBody?: Buffer;
}

/** Dispatches a single native HTTPS/H2 upstream attempt with bounded error buffering and attempt deadline enforcement. */
export function dispatchUpstreamHttpsCall(
  method: string,
  url: string,
  headers: Record<string, string | string[]>,
  payload: Buffer,
  upstreamHost: string,
  onReqCreated?: (req: http.ClientRequest) => void,
  deadlineAt?: number,
  hasAlternativeAccounts: boolean = false,
  transportKey?: string,
  upstreamProxy?: string,
): Promise<UpstreamCallResult> {
  return new Promise((resolve, reject) => {
    const remainingDeadlineMs = deadlineAt ? deadlineAt - Date.now() : 60000;
    if (remainingDeadlineMs <= 0) {
      reject(new Error('Upstream attempt deadline exceeded before start'));
      return;
    }
    const defaultAttemptTimeoutMs = hasAlternativeAccounts ? 60000 : 90000;
    const attemptTimeoutMs = Math.min(defaultAttemptTimeoutMs, remainingDeadlineMs);
    const options: UpstreamHttpsRequestOptions = {
      hostname: upstreamHost, port: 443, path: url, method, headers,
      timeout: 300000, transportKey, upstreamProxy,
    };
    let settled = false, deadlineTimer: NodeJS.Timeout | null = null, upstreamResRef: http.IncomingMessage | null = null;
    const cleanupCall = () => { if (deadlineTimer) { clearTimeout(deadlineTimer); deadlineTimer = null; } };
    const upstreamReq = openUpstreamHttpsRequest(options, (upstreamRes) => {
      upstreamResRef = upstreamRes;
      const statusCode = upstreamRes.statusCode || 200;
      if (statusCode >= 400) {
        const chunks: Buffer[] = [];
        let totalBytes = 0, bodyTruncated = false;
        const MAX_ERROR_BODY_BYTES = 1024 * 1024;
        upstreamRes.on('data', (c) => {
          const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
          totalBytes += buf.length;
          if (totalBytes <= MAX_ERROR_BODY_BYTES) chunks.push(buf);
          else bodyTruncated = true;
        });
        upstreamRes.on('end', () => {
          if (settled) return;
          settled = true; cleanupCall();
          let finalBody = Buffer.concat(chunks);
          const resHeaders = { ...upstreamRes.headers };
          if (bodyTruncated) {
            delete resHeaders['content-encoding'];
            finalBody = Buffer.from(JSON.stringify({
              error: { code: statusCode, message: 'Upstream error response exceeded 1 MiB budget and was truncated.' },
            }), 'utf-8');
            resHeaders['content-type'] = 'application/json; charset=utf-8';
            resHeaders['content-length'] = String(finalBody.length);
          } else if (resHeaders['content-length'] !== undefined) {
            resHeaders['content-length'] = String(finalBody.length);
          }
          resolve({ statusCode, headers: resHeaders, bodyStream: upstreamRes, bufferedBody: finalBody });
        });
        upstreamRes.on('error', (err) => {
          if (settled) return;
          settled = true; cleanupCall(); reject(err);
        });
      } else {
        if (settled) return;
        settled = true; cleanupCall();
        resolve({ statusCode, headers: upstreamRes.headers, bodyStream: upstreamRes });
      }
    });
    onReqCreated?.(upstreamReq);
    upstreamReq.on('timeout', () => {
      upstreamReq.destroy(new Error('Upstream socket inactivity timeout after 300s'));
    });
    deadlineTimer = setTimeout(() => {
      cleanupCall();
      const timeoutErr = new Error(`Upstream attempt deadline exceeded after ${attemptTimeoutMs}ms`);
      upstreamReq.destroy(timeoutErr);
      if (upstreamResRef && !upstreamResRef.destroyed) upstreamResRef.destroy(timeoutErr);
      if (!settled) { settled = true; reject(timeoutErr); }
    }, attemptTimeoutMs);
    upstreamReq.on('error', (err) => {
      if (settled) return;
      settled = true; cleanupCall(); reject(err);
    });
    if (payload.length > 0) upstreamReq.write(payload);
    upstreamReq.end();
  });
}
