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
