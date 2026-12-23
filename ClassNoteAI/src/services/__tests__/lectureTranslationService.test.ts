/** 補上一堂課缺的中文翻譯。 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke as invokeRaw } from '@tauri-apps/api/core';

const invoke = invokeRaw as unknown as ReturnType<typeof vi.fn>;

type Row = { id: string; lecture_id: string; timestamp: number; text_en: string; text_zh?: string; fine_translation?: string };
type Fill = { id: string; text_zh: string };
const store: { settings: unknown; rows: Row[]; saves: Row[][]; fills: Fill[][] } = {
    settings: {}, rows: [], saves: [], fills: [],
};
const isBlank = (v?: string) => !v || !v.trim();
/** 模擬後端的條件式更新：只有譯文仍是空的那一句才填，只動 text_zh。 */
function backendFill(items: Fill[]): number {
    let filled = 0;
    store.rows = store.rows.map((r) => {
        const item = items.find((i) => i.id === r.id);
        if (!item || !isBlank(r.text_zh) || !isBlank(r.fine_translation)) return r;
        filled += 1;
        return { ...r, text_zh: item.text_zh };
    });
    return filled;
}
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
    store.fills = [];
    translate.mockReset().mockImplementation(async (text: string) => ({ translated_text: `譯：${text}` }));
    invoke.mockReset().mockImplementation(async (cmd: string, args?: { lectureId: string; items: Fill[] }) => {
        if (cmd === 'fill_missing_subtitle_translations') {
            store.fills.push(args!.items);
            return backendFill(args!.items);
        }
        return null;
    });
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

        expect(result).toEqual({ translated: 3, failed: 0, keptExisting: 0 });
        expect(translate.mock.calls.map((c) => c[0])).toEqual(['Sentence 1.', 'Sentence 2.', 'Sentence 3.']);
        expect(translate.mock.calls[0].slice(1, 5)).toEqual(['en', 'zh-TW', true, 'google']);
        // 只送「哪一句、譯文」，不送整列；也不走會整列覆寫的一般存字幕。
        expect(store.fills.flat()).toEqual([
            { id: 's1', text_zh: '譯：Sentence 1.' },
            { id: 's2', text_zh: '譯：Sentence 2.' },
            { id: 's3', text_zh: '譯：Sentence 3.' },
        ]);
        expect(store.saves).toEqual([]);
        expect(store.rows.map((r) => r.text_zh)).toEqual([
            '第零句。', '譯：Sentence 1.', '譯：Sentence 2.', '譯：Sentence 3.',
        ]);
        expect(progress[progress.length - 1]).toEqual([3, 3]);
    });

    it('沒有缺的就什麼都不做', async () => {
        store.rows = [row(0, '有')];
        expect(await translateMissingSubtitles('lec')).toEqual({ translated: 0, failed: 0, keptExisting: 0 });
        expect(translate).not.toHaveBeenCalled();
    });

    it('個別句子失敗不影響其他句，失敗的句數照實回報', async () => {
        translate.mockImplementationOnce(async () => ({ translated_text: '好' }))
            .mockImplementationOnce(async () => { throw new Error('timeout'); })
            .mockImplementationOnce(async () => ({ translated_text: '' }));
        const result = await translateMissingSubtitles('lec');
        expect(result).toEqual({ translated: 1, failed: 2, keptExisting: 0 });
        expect(store.fills.flat().map((r) => r.id)).toEqual(['s1']);
    });

    it('翻譯服務完全不能用：很快停下並說明，不存任何東西', async () => {
        store.rows = Array.from({ length: 50 }, (_, i) => row(i));
        translate.mockRejectedValue(new Error('connection refused'));
        await expect(translateMissingSubtitles('lec')).rejects.toThrow('沒有補上任何譯文');
        expect(translate).toHaveBeenCalledTimes(3);
        expect(store.saves).toEqual([]);
        expect(store.fills).toEqual([]);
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

describe('第七輪審查的反例：補譯文期間使用者自己改了譯文', () => {
    it('翻譯還沒回來時使用者先填了那一句：手動譯文留著，機器譯文不蓋上去', async () => {
        store.rows = [row(1)];
        translate.mockImplementationOnce(async () => {
            // 翻譯服務還在跑的時候，使用者在畫面上自己填了這一句。
            store.rows = [{ ...store.rows[0], text_zh: '手動譯文' }];
            return { translated_text: '機器譯文' };
        });

        const result = await translateMissingSubtitles('lec');

        expect(store.rows[0].text_zh).toBe('手動譯文');
        // 整列覆寫的那條路完全沒有被用到。
        expect(store.saves).toEqual([]);
        expect(result).toEqual({ translated: 0, failed: 0, keptExisting: 1 });
    });

    it('累積一批還沒存的期間改的譯文和其他欄位都不會被舊資料蓋回去', async () => {
        store.rows = [row(1), row(2), row(3)];
        translate.mockImplementation(async (text: string) => {
            if (text === 'Sentence 3.') {
                // 第三句翻譯時：使用者改了第一句的原文、填了第二句的譯文。
                store.rows = store.rows.map((r) =>
                    r.id === 's1' ? { ...r, text_en: 'Edited by the user.' }
                        : r.id === 's2' ? { ...r, text_zh: '我自己翻的' } : r);
            }
            return { translated_text: `譯：${text}` };
        });

        const result = await translateMissingSubtitles('lec');

        expect(store.rows.map((r) => [r.text_en, r.text_zh])).toEqual([
            ['Edited by the user.', '譯：Sentence 1.'],
            ['Sentence 2.', '我自己翻的'],
            ['Sentence 3.', '譯：Sentence 3.'],
        ]);
        expect(result).toEqual({ translated: 2, failed: 0, keptExisting: 1 });
        // 送給後端的每一筆只有編號和譯文兩個欄位。
        for (const item of store.fills.flat()) expect(Object.keys(item).sort()).toEqual(['id', 'text_zh']);
    });
});
