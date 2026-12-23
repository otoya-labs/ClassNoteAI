/** 補上一堂課缺的中文翻譯。 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke as invokeRaw } from '@tauri-apps/api/core';

const invoke = invokeRaw as unknown as ReturnType<typeof vi.fn>;

type Row = { id: string; lecture_id: string; timestamp: number; text_en: string; text_zh?: string; fine_translation?: string };
const store: { settings: unknown; rows: Row[]; saves: Row[][] } = { settings: {}, rows: [], saves: [] };
vi.mock('../storageService', () => ({
    storageService: {
        getAppSettings: vi.fn(async () => store.settings),
        getSubtitles: vi.fn(async () => store.rows),
        saveSubtitles: vi.fn(async (rows: Row[]) => { store.saves.push(rows); }),
    },
}));
const translate = vi.fn();
vi.mock('../translationService', () => ({
    translateRough: (...args: unknown[]) => translate(...args),
}));

import { missingTranslationCount, translateMissingSubtitles } from '../lectureTranslationService';

const row = (i: number, zh?: string): Row => ({
    id: `s${i}`, lecture_id: 'lec', timestamp: i * 5, text_en: `Sentence ${i}.`, text_zh: zh,
});

beforeEach(() => {
    store.settings = { translation: { provider: 'google', target_language: 'zh-TW' } };
    store.rows = [row(0, '第零句。'), row(1), row(2), row(3, '   ')];
    store.saves = [];
    translate.mockReset().mockImplementation(async (text: string) => ({ translated_text: `譯：${text}` }));
    invoke.mockReset().mockResolvedValue(null);
});

describe('missingTranslationCount', () => {
    it('只算有英文、沒有譯文的句子（空白譯文也算沒有）', () => {
        expect(missingTranslationCount(store.rows)).toBe(3);
        expect(missingTranslationCount([{ text_en: 'a', fine_translation: '有' }])).toBe(0);
        expect(missingTranslationCount([{ text_en: '  ' }])).toBe(0);
    });
});

describe('translateMissingSubtitles', () => {
    it('只翻缺的句子，已有譯文的不動，並回報進度', async () => {
        const progress: Array<[number, number]> = [];
        const result = await translateMissingSubtitles('lec', (d, t) => progress.push([d, t]));

        expect(result).toEqual({ translated: 3, failed: 0 });
        expect(translate.mock.calls.map((c) => c[0])).toEqual(['Sentence 1.', 'Sentence 2.', 'Sentence 3.']);
        expect(translate.mock.calls[0].slice(1, 5)).toEqual(['en', 'zh-TW', true, 'google']);
        const saved = store.saves.flat();
        expect(saved.map((r) => [r.id, r.text_zh])).toEqual([
            ['s1', '譯：Sentence 1.'], ['s2', '譯：Sentence 2.'], ['s3', '譯：Sentence 3.'],
        ]);
        expect(progress[progress.length - 1]).toEqual([3, 3]);
    });

    it('沒有缺的就什麼都不做', async () => {
        store.rows = [row(0, '有')];
        expect(await translateMissingSubtitles('lec')).toEqual({ translated: 0, failed: 0 });
        expect(translate).not.toHaveBeenCalled();
    });

    it('個別句子失敗不影響其他句，失敗的句數照實回報', async () => {
        translate.mockImplementationOnce(async () => ({ translated_text: '好' }))
            .mockImplementationOnce(async () => { throw new Error('timeout'); })
            .mockImplementationOnce(async () => ({ translated_text: '' }));
        const result = await translateMissingSubtitles('lec');
        expect(result).toEqual({ translated: 1, failed: 2 });
        expect(store.saves.flat().map((r) => r.id)).toEqual(['s1']);
    });

    it('翻譯服務完全不能用：很快停下並說明，不存任何東西', async () => {
        store.rows = Array.from({ length: 50 }, (_, i) => row(i));
        translate.mockRejectedValue(new Error('connection refused'));
        await expect(translateMissingSubtitles('lec')).rejects.toThrow('沒有補上任何譯文');
        expect(translate).toHaveBeenCalledTimes(3);
        expect(store.saves).toEqual([]);
    });

    it('翻譯關閉或沒裝模型時直接說明該去哪裡處理', async () => {
        store.settings = { translation: { enabled: false } };
        await expect(translateMissingSubtitles('lec')).rejects.toThrow('自動翻譯是關閉的');

        store.settings = { translation: { provider: 'gemma' } };
        invoke.mockImplementation(async (cmd: string) =>
            cmd === 'get_gemma_status' ? { model_present: false, sidecar_running: false } : null);
        await expect(translateMissingSubtitles('lec')).rejects.toThrow('還沒有安裝翻譯模型');
        expect(translate).not.toHaveBeenCalled();
    });

    it('連按兩次只會跑一個', async () => {
        const results = await Promise.allSettled([translateMissingSubtitles('lec'), translateMissingSubtitles('lec')]);
        expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
        expect(translate).toHaveBeenCalledTimes(3);
    });
});
