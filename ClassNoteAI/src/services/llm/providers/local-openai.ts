import { fetch } from '@tauri-apps/plugin-http';
import { keyStore } from '../keyStore';
import { completeOpenAICompatible, streamOpenAICompatible, type OpenAICompatConfig } from '../openai-compat';
import { LLMError, type LLMModelInfo, type LLMProvider, type LLMRequest } from '../types';

export const LOCAL_PROVIDER_ID = 'local-openai';
export const DEFAULT_LOCAL_ENDPOINT = 'http://127.0.0.1:1234/v1';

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

export function readLocalConnection(): LocalConnection | null {
  try {
    const data = JSON.parse(keyStore.get(LOCAL_PROVIDER_ID, 'connection') ?? 'null');
    if (typeof data?.model !== 'string' || !data.model.trim()) return null;
    return { endpoint: localEndpoint(data.endpoint), model: data.model.trim() };
  } catch {
    return null;
  }
}

export function saveLocalConnection(connection: LocalConnection | null): void {
  if (connection) {
    const endpoint = localEndpoint(connection.endpoint);
    const model = connection.model.trim();
    if (!model) throw new Error('請選擇模型。');
    keyStore.set(LOCAL_PROVIDER_ID, 'connection', JSON.stringify({ endpoint, model }));
    const stored = readLocalConnection();
    if (stored?.endpoint !== endpoint || stored.model !== model) throw new Error('無法儲存本機模型設定。');
  } else {
    keyStore.clear(LOCAL_PROVIDER_ID, 'connection');
    if (readLocalConnection()) throw new Error('無法清除本機模型設定。');
  }
}

function localRequestFailed(error: unknown): never {
  // Tauri may reject with a string instead of an Error. Preserve API,
  // parsing and cancellation failures instead of calling them all offline.
  if (!(error instanceof LLMError) && !/abort/i.test(String(error)) &&
      /error sending request|failed to fetch|fetch failed|connection refused|^offline$/i.test(
        error instanceof Error ? error.message : String(error),
      )) {
    throw new LLMError(
      '無法連上本機 AI。請啟動模型服務，再到「個人頁 → 雲端 AI 助理 → 本機 AI」檢查網址並重新讀取模型。',
      'network', LOCAL_PROVIDER_ID, error,
    );
  }
  throw error;
}

export async function discoverLocalModels(endpoint: string): Promise<string[]> {
  const response = await fetch(localEndpoint(endpoint) + '/models', {
    maxRedirections: 0,
    connectTimeout: 5000,
    signal: AbortSignal.timeout(10000),
  }).catch(localRequestFailed);
  if (!response.ok) throw new Error('讀取模型失敗，HTTP ' + response.status);
  const { data } = await response.json();
  const ids = new Set<string>();
  if (Array.isArray(data)) {
    for (const item of data) {
      const id = typeof item?.id === 'string' ? item.id.trim() : '';
      if (id && !/embed(?:ding)?/i.test(id)) ids.add(id);
    }
  }
  if (!ids.size) throw new Error('找不到可用的對話模型，請確認本機伺服器已載入模型。');
  return [...ids];
}

export class LocalOpenAIProvider implements LLMProvider {
  readonly descriptor = {
    id: LOCAL_PROVIDER_ID,
    displayName: '本機 AI',
    authType: 'local' as const,
  };

  async isConfigured() {
    return readLocalConnection() !== null;
  }

  async testConnection() {
    const connection = readLocalConnection();
    if (!connection) return { ok: false, message: '尚未設定本機模型。' };
    try {
      const models = await discoverLocalModels(connection.endpoint);
      return models.includes(connection.model)
        ? { ok: true, message: connection.model }
        : { ok: false, message: '此伺服器找不到已選的模型，請重新選擇。' };
    } catch (err) {
      return { ok: false, message: String(err) };
    }
  }

  async listModels(): Promise<LLMModelInfo[]> {
    const connection = readLocalConnection();
    if (!connection) return [];
    // Pin both low- and high-tier tasks to the explicitly selected model.
    const id = connection.model;
    const vision = /(?:^|[-_/])(?:vl|vision|llava)(?:$|[-_/])/i.test(id);
    return [{ id, displayName: id, capabilities: { streaming: true, vision } }];
  }

  private config(request: LLMRequest): OpenAICompatConfig {
    const connection = readLocalConnection();
    if (!connection || connection.model !== request.model) {
      throw new LLMError('本機模型設定已變更，請重試。', 'provider', LOCAL_PROVIDER_ID);
    }
    return {
      endpoint: connection.endpoint + '/chat/completions',
      providerId: LOCAL_PROVIDER_ID,
      headers: { 'Content-Type': 'application/json' },
      maxRedirections: 0,
    };
  }

  async complete(request: LLMRequest) {
    return completeOpenAICompatible(this.config(request), request).catch(localRequestFailed);
  }

  async *stream(request: LLMRequest) {
    try {
      yield* streamOpenAICompatible(this.config(request), request);
    } catch (error) {
      localRequestFailed(error);
    }
  }
}
