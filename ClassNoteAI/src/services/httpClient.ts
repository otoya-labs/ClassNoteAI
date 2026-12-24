/**
 * The single way the renderer talks to remote services (#50).
 *
 * Wraps Tauri plugin-http `fetch` with a timeout, retry with backoff for
 * idempotent requests, one error type for transport failures, and logs
 * that never contain headers, bodies, query strings or token-like paths.
 *
 * HTTP error statuses are NOT thrown: the caller still gets the `Response`
 * and decides what 401 / 404 / 429 means for its own feature.
 */

import { fetch, type ClientOptions } from '@tauri-apps/plugin-http';

export type HttpErrorKind = 'network' | 'timeout';

export class HttpError extends Error {
  readonly kind: HttpErrorKind;

  constructor(kind: HttpErrorKind, message: string) {
    super(message);
    // `TimeoutError` is the name retry classifiers already treat as transient.
    this.name = kind === 'timeout' ? 'TimeoutError' : 'HttpError';
    this.kind = kind;
  }
}

/** A failure that another attempt cannot fix. Its message is shown as is. */
export class PermanentHttpError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PermanentHttpError';
  }
}

export type HttpOptions = RequestInit & ClientOptions & {
  /** Sends the request. Defaults to the Tauri HTTP plugin. */
  transport?: (url: string, init: RequestInit & ClientOptions) => Promise<Response>;
  /** Time allowed until response headers arrive. 0 disables it. */
  timeoutMs?: number;
  /** Extra attempts. Only honoured for GET and HEAD. */
  retries?: number;
};

export const READ_TIMEOUT_MS = 30_000;
// Non-streaming generation on a slow local model only answers when it is done.
export const WRITE_TIMEOUT_MS = 600_000;
const DEFAULT_RETRIES = 2;
const BACKOFF_MS = 400;
const MAX_RETRY_AFTER_MS = 5_000;
const RETRY_STATUSES = new Set([429, 502, 503, 504]);

/** Keeps enough of a URL to identify the service, and nothing secret. */
export function redactUrl(url: string): string {
  try {
    const { origin, pathname } = new URL(url);
    const path = pathname
      // Everything under a Canvas /feeds/ URL is a capability token.
      .replace(/(\/feeds)\/.*/, '$1/***')
      .split('/')
      .map((part) => (part.length >= 16 ? '***' : part))
      .join('/');
    return origin + path;
  } catch {
    return '<invalid url>';
  }
}

function redactText(text: string): string {
  return text.replace(/https?:\/\/[^\s"'()]+/g, redactUrl);
}

function retryDelay(attempt: number, response?: Response): number | null {
  const header = response?.headers?.get('retry-after');
  const seconds = header ? Number(header) : NaN;
  if (Number.isFinite(seconds)) {
    // A long server-imposed wait is for the caller to report, not to sit through.
    return seconds * 1000 <= MAX_RETRY_AFTER_MS ? seconds * 1000 : null;
  }
  return BACKOFF_MS * 2 ** attempt;
}

function sleep(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    const cancel = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', cancel);
      resolve();
    }, ms);
    if (signal?.aborted) cancel();
    else signal?.addEventListener('abort', cancel, { once: true });
  });
}

export async function httpFetch(url: string, options: HttpOptions = {}): Promise<Response> {
  const { timeoutMs, retries = DEFAULT_RETRIES, transport = fetch, signal, ...init } = options;
  const method = (init.method ?? 'GET').toUpperCase();
  const idempotent = method === 'GET' || method === 'HEAD';
  const attempts = idempotent ? retries + 1 : 1;
  const limit = timeoutMs ?? (idempotent ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS);
  const label = `[http] ${method} ${redactUrl(url)}`;

  for (let attempt = 0; ; attempt++) {
    const controller = new AbortController();
    const forwardAbort = () => controller.abort();
    // Stays attached after the headers so that cancelling also stops a stream.
    if (signal?.aborted) forwardAbort();
    else signal?.addEventListener('abort', forwardAbort, { once: true });
    let timedOut = false;
    const timer = limit > 0
      ? setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, limit)
      : undefined;
    const started = Date.now();
    const last = attempt + 1 >= attempts;

    try {
      const response = await transport(url, { ...init, signal: controller.signal });
      const delay = !last && RETRY_STATUSES.has(response.status)
        ? retryDelay(attempt, response)
        : null;
      if (delay === null) return response;
      console.warn(`${label} -> ${response.status}, retry in ${delay}ms`);
      await response.body?.cancel().catch(() => {});
      await sleep(delay, signal);
    } catch (error) {
      // The caller cancelled: keep the original abort error.
      if (signal?.aborted || error instanceof PermanentHttpError) throw error;
      const elapsed = Date.now() - started;
      if (timedOut) {
        console.warn(`${label} timed out after ${elapsed}ms`);
        throw new HttpError('timeout', `Request timed out after ${limit / 1000}s`);
      }
      // Tauri may reject with a plain string.
      const message = redactText(error instanceof Error ? error.message : String(error));
      console.warn(`${label} failed after ${elapsed}ms: ${message}`);
      if (last) throw new HttpError('network', message);
      await sleep(retryDelay(attempt)!, signal);
    } finally {
      clearTimeout(timer);
    }
  }
}
