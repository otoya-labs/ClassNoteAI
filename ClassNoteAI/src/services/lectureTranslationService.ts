/**
 * 補上一堂課缺的中文翻譯。
 *
 * 結束錄音時翻譯來不及做完，或錄音當下沒有開翻譯，字幕會只有英文。這裡把
 * 沒有譯文的句子逐句送去翻（用設定裡同一個翻譯服務），翻好一批存一批；
 * 已經有譯文的句子不動。
 *
 * 存的時候只送「哪一句、譯文是什麼」，由後端在「那一句的譯文仍然是空的」
 * 時才填入，而且只動譯文欄位。補譯文要跑好幾分鐘，這段時間使用者手動改的
 * 譯文或其他欄位不會被開始時讀到的舊資料蓋掉。
 */

import { invoke } from '@tauri-apps/api/core';
import { authService } from './authService';
import { storageService } from './storageService';
import { translateRough } from './translationService';
import type { Subtitle } from '../types';

const SAVE_EVERY = 20;

const hasTranslation = (sub: Pick<Subtitle, 'text_zh' | 'fine_translation'>) =>
    Boolean(sub.fine_translation?.trim() || sub.text_zh?.trim());

const hasText = (sub: Pick<Subtitle, 'text_en' | 'fine_text'>) =>
    Boolean((sub.fine_text || sub.text_en || '').trim());

/** 有英文但沒有譯文的句數。 */
export function missingTranslationCount(
    subtitles: ReadonlyArray<Pick<Subtitle, 'text_en' | 'fine_text' | 'text_zh' | 'fine_translation'>>,
): number {
    return subtitles.filter((s) => hasText(s) && !hasTranslation(s)).length;
}

export interface TranslateMissingResult {
    /** 實際填進去的句數。 */
    translated: number;
    failed: number;
    /** 翻好了但沒有寫入的句數：這段期間那一句已經有譯文（使用者自己改的）。 */
    keptExisting: number;
}

let running: string | null = null;

export async function translateMissingSubtitles(
    lectureId: string,
    onProgress?: (done: number, total: number) => void,
): Promise<TranslateMissingResult> {
    // 同步檢查並占住，連按兩次只會跑一個。
    if (running) throw new Error('正在補另一堂課的譯文，請等它完成。');
    running = lectureId;
    try {
        const settings = (await storageService.getAppSettings())?.translation;
        if (settings?.enabled === false) {
            throw new Error('自動翻譯是關閉的。請先到「設定 › 翻譯」開啟，再回來補上譯文。');
        }
        const provider = settings?.provider ?? 'gemma';
        const endpoint = settings?.gemma_endpoint?.trim() || undefined;
        if (provider === 'gemma' && !endpoint) {
            const status = await invoke<{ model_present: boolean; sidecar_running: boolean }>(
                'get_gemma_status',
            ).catch(() => null);
            if (status?.model_present === false && status.sidecar_running === false) {
                throw new Error('還沒有安裝翻譯模型。請先到「設定 › 翻譯」安裝或改用其他翻譯服務。');
            }
        }
        const source = settings?.source_language;
        const from = source && source !== 'auto' ? source : 'en';
        const to = settings?.target_language || 'zh-TW';

        const all = await storageService.getSubtitles(lectureId);
        const todo = all.filter((s) => hasText(s) && !hasTranslation(s));
        if (todo.length === 0) return { translated: 0, failed: 0, keptExisting: 0 };

        const userId = authService.getUser()?.username || 'default_user';
        let gotText = 0;
        let filled = 0;
        let failed = 0;
        let firstError: unknown = null;
        let unsaved: Array<{ id: string; text_zh: string }> = [];
        const flush = async () => {
            if (unsaved.length === 0) return;
            const batch = unsaved;
            unsaved = [];
            // 後端只在該句譯文仍是空的時才填，回傳實際填了幾句。
            const written = await invoke<number>('fill_missing_subtitle_translations', {
                lectureId,
                items: batch,
                userId,
            });
            filled += typeof written === 'number' ? written : batch.length;
        };

        for (let i = 0; i < todo.length; i += 1) {
            const sub = todo[i];
            try {
                const result = await translateRough(
                    (sub.fine_text || sub.text_en || '').trim(),
                    from,
                    to,
                    /* useCache */ true,
                    provider,
                    settings?.google_api_key,
                    endpoint,
                );
                const zh = (result.translated_text || '').trim();
                if (zh) {
                    unsaved.push({ id: sub.id, text_zh: zh });
                    gotText += 1;
                } else {
                    failed += 1;
                }
            } catch (err) {
                failed += 1;
                firstError ??= err;
                // 一開始就連續失敗＝翻譯服務根本不能用，不要讓使用者等完整堂。
                if (gotText === 0 && failed >= 3) break;
            }
            if (unsaved.length >= SAVE_EVERY) await flush();
            onProgress?.(i + 1, todo.length);
        }
        await flush();

        if (gotText === 0) {
            const reason = firstError instanceof Error ? firstError.message : firstError ? String(firstError) : '';
            throw new Error(`翻譯服務沒有回應，沒有補上任何譯文。${reason ? `（${reason}）` : ''}`);
        }
        return { translated: filled, failed, keptExisting: gotText - filled };
    } finally {
        running = null;
    }
}
