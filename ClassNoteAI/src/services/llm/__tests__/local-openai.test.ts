import { fetch } from '@tauri-apps/plugin-http';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { keyStore } from '../keyStore';
import { setDefaultProvider } from '../defaultProvider';
import { resolveActiveProvider } from '../registry';
import {
  DEFAULT_LOCAL_ENDPOINT, discoverLocalModels, LOCAL_PROVIDER_ID,
  LocalOpenAIProvider, readLocalConnection, saveLocalConnection, testLocalChat,
} from '../providers/local-openai';
import { chat, chatStream, extractSyllabus, generateQA } from '../tasks';
import { remoteOcrService } from '../../remoteOcrService';
import { usageTracker } from '../usageTracker';

const http = vi.mocked(fetch);
const model = 'qwen3-vl-30b';
const endpoint = DEFAULT_LOCAL_ENDPOINT;

function configure() {
  keyStore.set('github-models', 'pat', 'synthetic-only');
  saveLocalConnection({ endpoint, model });
  setDefaultProvider(LOCAL_PROVIDER_ID);
}

function completion(content: string) {
  return Response.json({ choices: [{ message: { content }, finish_reason: 'stop' }] });
}

describe('local OpenAI-compatible provider', () => {
  beforeEach(() => {
    http.mockReset();
  });

  it('tests the draft with a bounded, synthetic request without changing saved settings', async () => {
    configure();
    http.mockResolvedValueOnce(completion('OK'));
    const result = await testLocalChat({ endpoint: 'http://localhost:7654/v1', model: 'other' });
    expect(result.ok).toBe(true);
    expect(http).toHaveBeenCalledTimes(1);
    const [url, init] = http.mock.calls[0];
    expect(url).toBe('http://127.0.0.1:7654/v1/chat/completions');
    expect(init?.method).toBe('POST');
    expect(init?.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(init?.maxRedirections).toBe(0);
    expect(init?.signal).toBeTruthy();
    expect(JSON.parse(init!.body as string)).toEqual({
      model: 'other', stream: false, max_tokens: 128, messages: [{ role: 'user', content: '請只回覆 OK。' }],
    });
    expect(readLocalConnection()).toEqual({ endpoint, model });
  });

  it.each([401, 403])('explains HTTP %i on testConnection without displaying the server body', async (status) => {
    configure();
    http.mockResolvedValueOnce(new Response('private response', { status }));
    const result = await new LocalOpenAIProvider().testConnection();
    expect(result.ok).toBe(false);
    expect(result.message).toContain('HTTP ' + status);
    expect(result.message).toContain('僅支援免金鑰');
    expect(result.message).not.toContain('private response');
    expect(http.mock.calls[0][0]).toBe(endpoint + '/chat/completions');
    expect(http).toHaveBeenCalledTimes(1);
  });

  it('rejects blank replies, discovery payloads and timeouts', async () => {
    configure();
    const provider = new LocalOpenAIProvider();
    http.mockResolvedValueOnce(completion('   ')).mockResolvedValueOnce(Response.json({ data: [{ id: model }] }))
      .mockRejectedValueOnce(new Error('AbortError'));
    expect((await provider.testConnection()).ok).toBe(false);
    expect((await provider.testConnection()).ok).toBe(false);
    expect((await provider.testConnection()).message).toContain('逾時');
  });

  it('discovers distinct chat models over loopback without credentials or redirects', async () => {
    http.mockResolvedValueOnce(Response.json({
      data: [{ id: 'text-embedding-test' }, { id: model }, {}, { id: 'small' }, { id: model }],
    }));
    expect(await discoverLocalModels('http://localhost:1234/v1/')).toEqual([model, 'small']);
    const [url, init] = http.mock.calls[0];
    expect(url).toBe(endpoint + '/models');
    expect(init?.maxRedirections).toBe(0);
    expect(init?.headers).toBeUndefined();
    expect(readLocalConnection()).toBeNull();
  });

  it.each([
    'http://127.0.0.1.example.org:1234/v1', 'http://localhost:1234@evil.example/v1',
    'http://192.168.0.2:1234/v1', 'http://127.0.0.1:65536/v1', 'http://127.0.0.1:1234/v1?x=1',
  ])('rejects unsafe discovery and restored endpoints without cloud fallback: %s', async (url) => {
    configure();
    await expect(discoverLocalModels(url)).rejects.toThrow();
    expect((await testLocalChat({ endpoint: url, model })).ok).toBe(false);
    localStorage.setItem('classnote-local-ai:default_user', JSON.stringify({ endpoint: url, model }));
    expect(await resolveActiveProvider()).toBeNull();
    await expect(chat([{ role: 'user', content: 'CS 101' }])).rejects.toMatchObject({ kind: 'auth' });
    expect(http).not.toHaveBeenCalled();
  });

  it('fails locally when the selected server is offline', async () => {
    configure();
    http.mockRejectedValueOnce(new Error('offline'));
    await expect(chat([{ role: 'user', content: 'CS 101' }])).rejects.toMatchObject({
      kind: 'network', providerId: LOCAL_PROVIDER_ID, message: expect.stringContaining('無法連上本機 AI'),
    });
    expect(http).toHaveBeenCalledTimes(1);
    expect(http.mock.calls[0][0]).toBe(endpoint + '/chat/completions');
  });

  it('gives recovery steps on native connection errors without retrying in the cloud', async () => {
    configure();
    const error = 'error sending request for url (' + endpoint + '/chat/completions)';
    http.mockRejectedValueOnce(error).mockRejectedValueOnce(new Error(error));
    await expect(discoverLocalModels(endpoint)).rejects.toThrow('啟動模型服務');
    const stream = chatStream([{ role: 'user', content: 'Which key?' }]);
    await expect(stream.next()).rejects.toMatchObject({
      kind: 'network', message: expect.stringContaining('重新讀取模型'),
    });
    expect(http.mock.calls.map(([url]) => url)).toEqual([endpoint + '/models', endpoint + '/chat/completions']);
  });

  it('streams through the selected local model and records token usage', async () => {
    configure();
    const events = [
      { choices: [{ delta: { content: '10' } }] },
      { choices: [{ delta: { content: '2' }, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 119, completion_tokens: 4 } },
    ];
    http.mockResolvedValueOnce(new Response(
      events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join('') + 'data: [DONE]\n\n',
    ));
    const chunks: string[] = [];
    for await (const delta of chatStream([{ role: 'user', content: 'Which Alex takes CS 101?' }])) {
      chunks.push(delta);
    }
    expect(chunks).toEqual(['10', '2']);
    expect(usageTracker.latest('chatStream')).toMatchObject({
      providerId: LOCAL_PROVIDER_ID, inputTokens: 119, outputTokens: 4,
    });
    const [url, init] = http.mock.calls[0];
    expect(url).toBe(endpoint + '/chat/completions');
    expect(init?.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(init?.maxRedirections).toBe(0);
    expect(JSON.parse(init!.body as string)).toMatchObject({ model, stream: true });
  });

  it('routes structured tasks through the pinned model without leaking a stored PAT', async () => {
    configure();
    http.mockResolvedValueOnce(completion(JSON.stringify({
      questions: [{ question: 'Which Alex?', answer: '102', timestamp: 0, level: 'recall' }],
    })));
    const result = await generateQA({ transcript: '[00:00] Alex 102 takes CS 101.', language: 'en' });
    expect(result[0]).toMatchObject({ answer: '102', timestamp: 0 });
    const [url, init] = http.mock.calls[0];
    expect(url).toBe(endpoint + '/chat/completions');
    expect(init?.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(init?.maxRedirections).toBe(0);
    expect(JSON.parse(init!.body as string)).toMatchObject({
      model, stream: false, response_format: { type: 'json_object' },
    });
  });

  it('uses a local vision model for OCR even with a configured cloud provider', async () => {
    configure();
    http.mockResolvedValueOnce(completion('Primary keys'));
    const result = await remoteOcrService.recognizePage('eA==', 1);
    expect(result).toMatchObject({ success: true, text: 'Primary keys' });
    const [url, init] = http.mock.calls[0];
    expect(url).toBe(endpoint + '/chat/completions');
    const body = JSON.parse(init!.body as string);
    expect(body.messages[1].content[1].image_url.url).toBe('data:image/png;base64,eA==');
  });

  it('accepts a fenced syllabus object and rejects non-object replies', async () => {
    configure();
    http.mockResolvedValueOnce(completion('```json\n{"instructor":"Sam Example"}\n```'))
      .mockResolvedValueOnce(completion('["wrong shape"]'));
    expect(await extractSyllabus('CS 101', 'Sam Example')).toEqual({ instructor: 'Sam Example' });
    expect(await extractSyllabus('CS 101', 'Sam Example')).toEqual({});
  });

  it('keeps undated topics free of invented calendar dates without removing explicit dates', async () => {
    configure();
    const response = JSON.stringify({
      time: 'Mon 10:00-11:00', start_date: '2026-04-01', end_date: '2026-04-08',
      schedule: ['(04/01) Primary keys', '(04/08) Foreign keys'],
    });
    http.mockResolvedValueOnce(completion(response)).mockResolvedValueOnce(completion(response));
    const source = 'Meets Mondays 10:00-11:00 in Room 42. Topics: Week 1 Primary keys, Week 2 Foreign keys.';
    expect(await extractSyllabus('Data Modeling 201', source)).toEqual({
      time: 'Mon 10:00-11:00', schedule: ['Primary keys', 'Foreign keys'],
    });
    const dated = await extractSyllabus('Data Modeling 201', 'April 1 Primary keys. April 8 Foreign keys.', {
      existing: { start_date: '2026-03-30' },
    });
    expect(dated.schedule).toEqual(['(04/01) Primary keys', '(04/08) Foreign keys']);
    expect(dated.start_date).toBe('2026-03-30');
  });

  it('does not invent office hours from the lecture time or overwrite user data', async () => {
    configure();
    const response = JSON.stringify({
      time: 'Mon 10:00-11:00', instructor_office_hours: 'Monday 10:00-11:00', location: 'Room 31',
    });
    http.mockResolvedValueOnce(completion(response)).mockResolvedValueOnce(completion(response));
    const result = await extractSyllabus('CS 101', 'Monday 10:00-11:00 in Room 31.', {
      existing: { location: 'Room 42' },
    });
    expect(result).toEqual({ time: 'Mon 10:00-11:00', location: 'Room 42' });
    const explicit = await extractSyllabus('CS 101', 'Office hours: Monday 10:00-11:00.');
    expect(explicit.instructor_office_hours).toBe('Monday 10:00-11:00');
  });
});
