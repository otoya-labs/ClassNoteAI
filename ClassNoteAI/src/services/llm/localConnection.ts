/**
 * Where the local AI's address and model name are kept.
 *
 * They are not secret, so they are an ordinary per-user setting. Through 0.7.4
 * they were an entry in the OS credential store, and a locked or denied store
 * made the local AI look unconfigured after every restart.
 *
 * This module never reads from `keyStore`. When an old entry is found there
 * while the keys are loading, `keyStore` hands it over once, and only a checked
 * loopback address and model name are kept.
 */
import { LLMError } from './types';

export const LOCAL_PROVIDER_ID = 'local-openai';

export interface LocalConnection {
  endpoint: string;
  model: string;
}

// Restrict both model discovery and inference, including restored settings.
// Resolve "localhost" to a literal loopback address rather than consulting DNS.
export function localEndpoint(value: string): string {
  const match = /^http:\/\/(?:localhost|127\.0\.0\.1):(\d{1,5})\/v1\/?$/i.exec(value.trim());
  if (!match || Number(match[1]) < 1 || Number(match[1]) > 65535) {
    throw new LLMError('請輸入本機網址，例如 http://127.0.0.1:1234/v1。', 'provider', LOCAL_PROVIDER_ID);
  }
  return 'http://127.0.0.1:' + Number(match[1]) + '/v1';
}

const settingKey = (userId: string) => `classnote-local-ai:${userId}`;

function parseConnection(text: string | null): LocalConnection | null {
  try {
    const data = JSON.parse(text ?? 'null');
    if (typeof data?.model !== 'string' || !data.model.trim()) return null;
    return { endpoint: localEndpoint(data.endpoint), model: data.model.trim() };
  } catch {
    return null;
  }
}

export function loadConnection(userId: string): LocalConnection | null {
  try {
    return parseConnection(localStorage.getItem(settingKey(userId)));
  } catch {
    return null;
  }
}

/**
 * `null` is stored as such, so an old entry cannot bring a cleared connection
 * back. A failed write is only logged: the caller reads the value back.
 */
export function storeConnection(userId: string, connection: LocalConnection | null): void {
  try {
    localStorage.setItem(settingKey(userId), JSON.stringify(connection));
  } catch (error) {
    console.warn('[local-openai] could not store the connection:', error);
  }
}

const OLD_ENTRY = /^llm\.(.+)\.local-openai\.connection$/;

/** Take over what older versions stored, unless there is a newer setting. */
export function adoptOldConnections(entries: Record<string, unknown> | null | undefined): void {
  for (const [key, value] of Object.entries(entries ?? {})) {
    const userId = OLD_ENTRY.exec(key)?.[1];
    if (!userId || typeof value !== 'string') continue;
    const connection = parseConnection(value);
    try {
      if (connection && localStorage.getItem(settingKey(userId)) === null) storeConnection(userId, connection);
    } catch {
      /* storage not readable: tried again at the next launch */
    }
  }
}
