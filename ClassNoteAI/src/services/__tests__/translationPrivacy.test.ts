import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { setMockInvokeResult } from '../../test/setup';
import { clearTranslationCache, translateRough } from '../translationService';
import { translationPipeline } from '../streaming/translationPipeline';
import { subtitleStream, type SubtitleEvent } from '../streaming/subtitleStream';

const { getAppSettings } = vi.hoisted(() => ({ getAppSettings: vi.fn() }));
vi.mock('../storageService', () => ({ storageService: { getAppSettings } }));

beforeEach(() => {
  clearTranslationCache();
  translationPipeline.reset();
  getAppSettings.mockReset();
});

describe('subtitle translation privacy', () => {
  it('drains local subtitles without requests or retries when Gemma is not installed', async () => {
    getAppSettings.mockResolvedValue(null);
    setMockInvokeResult('get_gemma_status', { model_present: false, sidecar_running: false });
    const events: SubtitleEvent[] = [];
    const unsubscribe = subtitleStream.subscribe(event => events.push(event));
    try {
      for (const id of ['one', 'two', 'three']) {
        translationPipeline.enqueue({ id, sessionId: 'lecture', textEn: id, enqueuedAt: 0 });
      }
      await translationPipeline.awaitDrain();
      expect(invoke).toHaveBeenCalledExactlyOnceWith('get_gemma_status');
      expect(events.some(event => event.kind === 'translation_failed')).toBe(false);
      expect(translationPipeline.getQueueLength()).toBe(0);
    } finally {
      unsubscribe();
    }
  });

  it('checks again when a new recording starts after installing Gemma', async () => {
    getAppSettings.mockResolvedValue({ translation: { provider: 'gemma', gemma_endpoint: '' } });
    setMockInvokeResult('get_gemma_status', { model_present: false, sidecar_running: false });
    translationPipeline.enqueue({ id: 'a', sessionId: 'first', textEn: 'One.', enqueuedAt: 0 });
    await translationPipeline.awaitDrain();
    expect(invoke).toHaveBeenCalledExactlyOnceWith('get_gemma_status');

    translationPipeline.reset();
    setMockInvokeResult('get_gemma_status', { model_present: true, sidecar_running: false });
    setMockInvokeResult('translate_rough', { translated_text: '二', source: 'rough' });
    translationPipeline.enqueue({ id: 'b', sessionId: 'next', textEn: 'Two.', enqueuedAt: 0 });
    await translationPipeline.awaitDrain();
    expect(invoke).toHaveBeenCalledWith('translate_rough', expect.objectContaining({
      provider: 'gemma', gemmaEndpoint: undefined,
    }));
  });

  it.each([
    { model_present: false, sidecar_running: true },
    new Error('status unavailable'),
  ])('attempts translation when the sidecar is running or status is unknown (%s)', async status => {
    getAppSettings.mockResolvedValue(null);
    setMockInvokeResult('get_gemma_status', status);
    setMockInvokeResult('translate_rough', { translated_text: '測試', source: 'rough' });
    translationPipeline.enqueue({ id: 'a', sessionId: 'lecture', textEn: 'Test.', enqueuedAt: 0 });
    await translationPipeline.awaitDrain();
    expect(invoke).toHaveBeenCalledWith('translate_rough', expect.objectContaining({ provider: 'gemma' }));
  });

  it.each([
    { provider: 'gemma', gemma_endpoint: 'http://127.0.0.1:9090' },
    { provider: 'gemma', gemma_endpoint: 'http://127.0.0.1:8080' },
    { provider: 'local', gemma_endpoint: undefined },
  ])('honors an explicit provider or endpoint (%s)', async translation => {
    getAppSettings.mockResolvedValue({ translation });
    setMockInvokeResult('get_gemma_status', { model_present: false, sidecar_running: false });
    setMockInvokeResult('translate_rough', { translated_text: '測試', source: 'rough' });
    translationPipeline.enqueue({ id: 'a', sessionId: 'lecture', textEn: 'Test.', enqueuedAt: 0 });
    await translationPipeline.awaitDrain();
    expect(invoke).toHaveBeenCalledExactlyOnceWith('translate_rough', expect.objectContaining({
      provider: translation.provider, gemmaEndpoint: translation.gemma_endpoint,
    }));
  });

  it.each([undefined, 'gemma', 'local'])('never falls back to Google from %s', async provider => {
    getAppSettings.mockResolvedValue(provider ? { translation: { provider } } : null);
    setMockInvokeResult('translate_rough', new Error('local model unavailable'));
    await expect(translateRough('Private lecture.')).rejects.toThrow('local model unavailable');
    expect(invoke).toHaveBeenCalledWith('translate_rough', expect.objectContaining({ provider: 'gemma' }));
    expect(invoke).not.toHaveBeenCalledWith('translate_rough', expect.objectContaining({ provider: 'google' }));
  });

  it('keeps an explicit Google choice and reports the actual provider', async () => {
    getAppSettings.mockResolvedValue({ translation: { provider: 'google' } });
    setMockInvokeResult('translate_rough', { translated_text: '測試', source: 'rough' });
    const events: SubtitleEvent[] = [];
    const unsubscribe = subtitleStream.subscribe(event => events.push(event));
    try {
      translationPipeline.enqueue({ id: 'a', sessionId: 'lecture', textEn: 'Test.', enqueuedAt: 0 });
      await translationPipeline.awaitDrain();
      expect(invoke).toHaveBeenCalledWith('translate_rough', expect.objectContaining({ provider: 'google' }));
      expect(events).toContainEqual(expect.objectContaining({ kind: 'translation_ready', provider: 'google' }));
    } finally {
      unsubscribe();
    }
  });

  it('skips automatic translation even for already queued jobs after turning it off', async () => {
    getAppSettings.mockResolvedValue({ translation: { provider: 'google', enabled: false } });
    translationPipeline.pause();
    translationPipeline.enqueue({ id: 'a', sessionId: 'lecture', textEn: 'Test.', enqueuedAt: 0 });
    translationPipeline.resume();
    await translationPipeline.awaitDrain();
    await translateRough('Pasted subtitle.');
    expect(invoke).not.toHaveBeenCalled();
  });
});
