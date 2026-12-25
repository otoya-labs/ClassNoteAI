import { authService } from '../../authService';
import { httpFetch } from '../../httpClient';
import { keyStore } from '../keyStore';
import { completeOpenAICompatible, streamOpenAICompatible, type OpenAICompatConfig } from '../openai-compat';
import { LLMError, type LLMModelInfo, type LLMProvider, type LLMRequest } from '../types';

export const LOCAL_PROVIDER_ID = 'local-openai';
export const DEFAULT_LOCAL_ENDPOINT = 'http://127.0.0.1:1234/v1';
export const LOCAL_TEST_PROMPT = '請只回覆 OK。';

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

/**
 * The address and model name are not secret, so they are an ordinary setting.
 * Through 0.7.4 they were in the OS credential store, and a locked or denied
 * store made the local AI look unconfigured after every restart.
 */
const connectionKey = () => `classnote-local-ai:${authService.getUserIdSegment()}`;

/** The stored text; the word `null` after the user cleared the connection. */
function storedConnection(): string | null {
  const own = localStorage.getItem(connectionKey());
  if (own !== null) return own;
  const old = keyStore.get(LOCAL_PROVIDER_ID, 'connection');
  if (old !== null) localStorage.setItem(connectionKey(), old);
  return old;
}

export function readLocalConnection(): LocalConnection | null {
  try {
    const data = JSON.parse(storedConnection() ?? 'null');
    if (typeof data?.model !== 'string' || !data.model.trim()) return null;
    return { endpoint: localEndpoint(data.endpoint), model: data.model.trim() };
  } catch {
    return null;
  }
}

function writeConnection(text: string): void {
  try {
    localStorage.setItem(connectionKey(), text);
  } catch (error) {
    // The caller reads the value back and reports the failure.
    console.warn('[local-openai] could not store the connection:', error);
  }
}

export function saveLocalConnection(connection: LocalConnection | null): void {
  if (connection) {
    const endpoint = localEndpoint(connection.endpoint);
    const model = connection.model.trim();
    if (!model) throw new Error('請選擇模型。');
    writeConnection(JSON.stringify({ endpoint, model }));
    const stored = readLocalConnection();
    if (stored?.endpoint !== endpoint || stored.model !== model) throw new Error('無法儲存本機模型設定。');
  } else {
    // Kept as `null`, so an old copy in the credential store cannot return.
    writeConnection('null');
    if (keyStore.has(LOCAL_PROVIDER_ID, 'connection')) keyStore.clear(LOCAL_PROVIDER_ID, 'connection');
    if (readLocalConnection()) throw new Error('無法清除本機模型設定。');
  }
}

function localRequestFailed(error: unknown): never {
  if (error instanceof LLMError && error.kind === 'auth') {
    const status = /^HTTP (401|403)/.exec(error.message)?.[0];
    throw new LLMError(
      `本機服務拒絕存取${status ? `（${status}）` : ''}。目前僅支援免金鑰的本機服務，請確認網址與存取權限。`,
      'auth', LOCAL_PROVIDER_ID,
    );
  }
  // Tauri may reject with a string instead of an Error. Preserve API,
  // parsing and cancellation failures instead of calling them all offline.
  if (!(error instanceof LLMError) && !/abort/i.test(String(error)) &&
      /error sending request|failed to fetch|fetch failed|connection refused|^offline$/i.test(
        error instanceof Error ? error.message : String(error),
      )) {
    throw new LLMError(
      '無法連上本機 AI。請啟動模型服務，再到「個人頁 → AI 服務 → 本機 AI」檢查網址並重新讀取模型。',
      'network', LOCAL_PROVIDER_ID, error,
    );
  }
  throw error;
}

export async function discoverLocalModels(endpoint: string): Promise<string[]> {
  const response = await httpFetch(localEndpoint(endpoint) + '/models', {
    // Answer at once when the local server is not running.
    retries: 0,
    maxRedirections: 0,
    connectTimeout: 5000,
    signal: AbortSignal.timeout(10000),
  }).catch(localRequestFailed);
  if (response.status === 401 || response.status === 403) {
    localRequestFailed(new LLMError('HTTP ' + response.status, 'auth', LOCAL_PROVIDER_ID));
  }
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

function chatConfig(endpoint: string): OpenAICompatConfig {
  return {
    endpoint: localEndpoint(endpoint) + '/chat/completions',
    providerId: LOCAL_PROVIDER_ID,
    headers: { 'Content-Type': 'application/json' },
    maxRedirections: 0,
  };
}

// Test the form's draft directly, without saving it or using the active provider.
export async function testLocalChat({ endpoint, model }: LocalConnection) {
  if (!model.trim()) return { ok: false, message: '請選擇模型。' };
  const signal = AbortSignal.timeout(30000);
  try {
    const reply = await completeOpenAICompatible(chatConfig(endpoint), {
      model: model.trim(),
      messages: [{ role: 'user', content: LOCAL_TEST_PROMPT }],
      maxTokens: 128,
      signal,
    }).catch(localRequestFailed);
    if (typeof reply.content !== 'string' || !reply.content.trim()) {
      return { ok: false, message: '沒有收到文字回覆，請確認所選模型支援對話。' };
    }
    return { ok: true, message: `測試成功，已收到 ${model} 的回覆。` };
  } catch (err) {
    if (signal.aborted || /abort|timeout/i.test(String(err))) {
      return { ok: false, message: '測試對話逾時，請確認模型已載入後再試。' };
    }
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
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
    return testLocalChat(connection);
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
    return chatConfig(connection.endpoint);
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
