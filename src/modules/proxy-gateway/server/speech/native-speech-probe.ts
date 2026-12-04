import { once } from 'node:events';
import type { ClientHttp2Session, ClientHttp2Stream } from 'node:http2';
import { connectNativeSpeech, SPEECH_RPC } from './native-speech-connection';
import { decodeSpeechResponse, GrpcFrameDecoder, grpcFrame, setupMessage } from './native-speech-protocol';

export interface SpeechHandshakeProbeOptions {
  accessToken: string;
  model: string;
  projectId?: string;
  upstreamProxyUrl?: string;
  signal: AbortSignal;
}

export type SpeechHandshakeProbeOutcome =
  | { kind: 'ready'; httpStatus: number }
  | { kind: 'unauthenticated'; httpStatus: number; grpcStatus: number; message: string }
  | { kind: 'tos_violation'; httpStatus: number; grpcStatus: number; message: string }
  | { kind: 'validation_required'; httpStatus: number; grpcStatus: number; message: string; validationUrl?: string }
  | { kind: 'scope_required'; httpStatus: number; grpcStatus: number; message: string }
  | { kind: 'grpc_error'; httpStatus: number; grpcStatus: number; message: string }
  | { kind: 'http_error'; httpStatus: number; message: string }
  | { kind: 'invalid_response'; httpStatus: number; message: string };

export interface SpeechHandshakeProbeDeps {
  connect?: (proxyUrl: string | undefined, signal: AbortSignal) => Promise<ClientHttp2Session>;
}

function toSafeGoogleValidationUrl(raw: string): string | undefined {
  const match = /https:\/\/[^\s"'<>]+/.exec(raw);
  if (!match) return undefined;
  try {
    const parsed = new URL(match[0]);
    if (parsed.protocol !== 'https:') return undefined;
    if (!/(^|\.)google\.com$/i.test(parsed.hostname)) return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

/**
 * Performs a zero-audio gRPC setup handshake against native Speech-to-Text
 * (BidiGenerateContent). Resolves as soon as setupComplete or a gRPC/HTTP status arrives.
 */
export async function probeNativeSpeechHandshake(
  options: SpeechHandshakeProbeOptions,
  deps: SpeechHandshakeProbeDeps = {},
): Promise<SpeechHandshakeProbeOutcome> {
  if (options.signal.aborted) {
    throw new DOMException('Speech probe aborted', 'AbortError');
  }
  const session = await (deps.connect ?? connectNativeSpeech)(options.upstreamProxyUrl, options.signal);
  let stream: ClientHttp2Stream | undefined;

  return new Promise<SpeechHandshakeProbeOutcome>((resolve, reject) => {
    let settled = false;
    let httpStatus = 200;

    const finish = (outcome: SpeechHandshakeProbeOutcome) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(outcome);
    };

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAbort = () => fail(new DOMException('Speech probe aborted', 'AbortError'));

    const cleanup = () => {
      options.signal.removeEventListener('abort', onAbort);
      try { stream?.destroy(); } catch { /* ignore */ }
      try { session.destroy(); } catch { /* ignore */ }
    };

    options.signal.addEventListener('abort', onAbort, { once: true });
    session.on('error', (err) => fail(err));

    try {
      stream = session.request({
        ':method': 'POST',
        ':path': SPEECH_RPC,
        'content-type': 'application/grpc',
        te: 'trailers',
        authorization: `Bearer ${options.accessToken}`,
        ...(options.projectId ? { 'x-goog-user-project': options.projectId } : {}),
      });
    } catch (err) {
      fail(err);
      return;
    }

    const decoder = new GrpcFrameDecoder();

    const inspectGrpcHeaders = (headers: Record<string, unknown>) => {
      if (headers['grpc-status'] === undefined) return;
      const grpcStatus = Number(headers['grpc-status']);
      if (!Number.isFinite(grpcStatus) || grpcStatus === 0) return;

      let message = String(headers['grpc-message'] ?? '');
      try { message = decodeURIComponent(message); } catch { /* keep raw */ }

      if (grpcStatus === 16) {
        finish({ kind: 'unauthenticated', httpStatus: 401, grpcStatus, message });
        return;
      }
      if (grpcStatus === 7 && /insufficient[^\r\n]*scope|access_token_scope_insufficient/i.test(message)) {
        finish({ kind: 'scope_required', httpStatus: 403, grpcStatus, message });
        return;
      }
      if (grpcStatus === 7 && /disabled.*violation.*terms of service|violation of terms of service|tos_violation/i.test(message)) {
        finish({ kind: 'tos_violation', httpStatus: 403, grpcStatus, message });
        return;
      }
      if (grpcStatus === 7 && /validation_required/i.test(message)) {
        finish({
          kind: 'validation_required',
          httpStatus: 403,
          grpcStatus,
          message,
          validationUrl: toSafeGoogleValidationUrl(message),
        });
        return;
      }
      finish({
        kind: 'grpc_error',
        httpStatus: grpcStatus === 7 ? 403 : grpcStatus === 8 ? 429 : 502,
        grpcStatus,
        message,
      });
    };

    stream.on('response', (headers) => {
      const status = Number(headers[':status']);
      if (Number.isFinite(status)) httpStatus = status;
      inspectGrpcHeaders(headers);
      if (!settled && httpStatus !== 200) {
        finish({ kind: 'http_error', httpStatus, message: `HTTP ${httpStatus}` });
      }
    });

    stream.on('trailers', (headers) => {
      inspectGrpcHeaders(headers);
    });

    stream.on('data', (chunk: Buffer) => {
      if (settled) return;
      try {
        for (const frame of decoder.push(chunk)) {
          const decoded = decodeSpeechResponse(frame);
          if (decoded.setupComplete) {
            finish({ kind: 'ready', httpStatus });
            return;
          }
        }
      } catch {
        finish({ kind: 'invalid_response', httpStatus, message: 'Invalid gRPC frame' });
      }
    });

    stream.on('end', () => {
      if (!settled) {
        finish({ kind: 'invalid_response', httpStatus, message: 'Speech stream ended without setupComplete' });
      }
    });

    stream.on('close', () => {
      if (!settled) {
        finish({ kind: 'invalid_response', httpStatus, message: 'Speech stream closed prematurely' });
      }
    });

    stream.on('error', (err) => fail(err));

    void (async () => {
      const frame = grpcFrame(setupMessage(options.model));
      if (!stream!.write(frame)) {
        await once(stream!, 'drain', { signal: options.signal });
      }
    })().catch((err) => fail(err));
  });
}

export const nativeSpeechProbeRunner = {
  probe: probeNativeSpeechHandshake,
};
