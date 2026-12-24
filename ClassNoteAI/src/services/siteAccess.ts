/**
 * Reading a site the user pasted: a public course page, or a Canvas feed on
 * the school's own domain.
 *
 * The renderer's own HTTP scope only covers the services the app talks to.
 * These two commands do the request in Rust instead (`src-tauri/src/web_fetch.rs`),
 * which asks the user about each new site and refuses local addresses.
 */

import { invoke } from '@tauri-apps/api/core';
import { httpFetch, PermanentHttpError } from './httpClient';

export type SiteKind = 'page' | 'feed';

interface NativeError {
    kind: string;
    message: string;
}

interface NativePage {
    status: number;
    finalUrl: string;
    contentType: string;
    body: string;
}

/** Trying again can help with these; every other failure is final. */
const TRANSIENT = new Set(['network', 'timeout']);

function toError(error: unknown): Error {
    const native = error as Partial<NativeError> | null;
    if (typeof native?.kind !== 'string' || typeof native.message !== 'string') {
        return error instanceof Error ? error : new Error(String(error));
    }
    return TRANSIENT.has(native.kind)
        ? new Error(native.message)
        : new PermanentHttpError(native.message);
}

/**
 * Ask the user to allow the site in `url`, unless they already have. Rejects
 * with a message for the user when the answer is no or the URL is not
 * acceptable. Call it right after a user action, not from a background refresh.
 */
export async function allowSite(url: string, kind: SiteKind): Promise<void> {
    try {
        await invoke('allow_site', { url, kind });
    } catch (error) {
        throw toError(error);
    }
}

async function nativeFetch(url: string, kind: SiteKind, signal?: AbortSignal | null): Promise<Response> {
    const request = invoke<NativePage>('fetch_public_page', { url, kind }).catch((error) => {
        throw toError(error);
    });
    // A native command cannot be cancelled; stop waiting for it instead. It
    // ends by itself at its own time limit.
    const page = await new Promise<NativePage>((resolve, reject) => {
        const abort = () => reject(new DOMException('Aborted', 'AbortError'));
        if (signal?.aborted) abort();
        else signal?.addEventListener('abort', abort, { once: true });
        request.then(resolve, reject);
    });
    const response = new Response(page.body || null, {
        status: page.status,
        headers: { 'content-type': page.contentType },
    });
    Object.defineProperty(response, 'url', { value: page.finalUrl });
    return response;
}

/** GET a page or feed from a site the user allowed. */
export function fetchSite(url: string, kind: SiteKind, signal?: AbortSignal): Promise<Response> {
    return httpFetch(url, {
        signal,
        transport: (target, init) => nativeFetch(target, kind, init.signal),
    });
}
