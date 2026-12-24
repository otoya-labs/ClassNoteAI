/**
 * Exam-mark store · v0.7.x
 *
 * 「⚑ 標記考點」按下時把當下時間 + 字幕原文存進 localStorage，
 * lecture-scoped。沒做 schema 變動 (subtitle.is_exam_mark) 是因為：
 *  - 標記只是給使用者複習時看的 UI hint，沒進 RAG / 摘要 pipeline
 *  - 真要進 DB 等之後 concept extraction 一起設計欄位
 *
 * 之後 Schema 化的時候，這裡的 marks 會被一次性 migrate 進 subtitle 表。
 */

// cp75.3 — multi-user prefix. Was: 'classnote-exam-marks-v1:<lectureId>'.
// Now:    'classnote-exam-marks-v1:<userId>:<lectureId>'.
// Switching user wipes the mark visibility for the previous account
// (data still on disk under the old key prefix; not auto-migrated to
// avoid cross-user contamination).
const STORAGE_KEY_PREFIX = 'classnote-exam-marks-v1:';

import { authService } from './authService';
import type { Subtitle } from '../types';

export interface ExamMark {
    /** Seconds since recording start when 「⚑」 was pressed. */
    elapsedSec: number;
    /** Interim text or last visible caption. Empty for time-only marks and
     *  when captions lagged behind; see `captionAtMark`. */
    text: string;
    /** Wall-clock unix ms — for sort fallback. */
    markedAtMs: number;
    /** User-supplied label, default '考點'. */
    label?: string;
}

type Listener = (marks: ExamMark[]) => void;

const listeners = new Map<string, Set<Listener>>();

function key(lectureId: string): string {
    const userId = authService.getUserIdSegment();
    return `${STORAGE_KEY_PREFIX}${userId}:${lectureId}`;
}

/* ─── Quota-safe localStorage wrappers (W14) ──────────────────────
 * Throttled-warning toast so 5+ stores hitting quota in the same
 * frame don't pile up 5+ toasts. Lazy import avoids circular dep.
 */
let __lastQuotaToastAt = 0;
const __TOAST_COOLDOWN_MS = 5_000;

function fireQuotaToast() {
    const now = Date.now();
    if (now - __lastQuotaToastAt < __TOAST_COOLDOWN_MS) return;
    __lastQuotaToastAt = now;
    void import('./toastService').then(({ toastService }) => {
        toastService.warning(
            '本機儲存空間不足',
            '部分資料無法儲存。請至個人資料 → 資料 → 清除舊資料釋放空間。',
        );
    }).catch(() => {/* toast not available — best effort */});
}

function safeSetItem(k: string, value: string): boolean {
    try {
        localStorage.setItem(k, value);
        return true;
    } catch (err) {
        console.warn('[examMarksStore] localStorage write failed', err);
        fireQuotaToast();
        return false;
    }
}

export function getExamMarks(lectureId: string): ExamMark[] {
    try {
        const raw = localStorage.getItem(key(lectureId));
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? (parsed as ExamMark[]) : [];
    } catch {
        return [];
    }
}

function writeMarks(lectureId: string, marks: ExamMark[]): boolean {
    if (!safeSetItem(key(lectureId), JSON.stringify(marks))) return false;
    const subs = listeners.get(lectureId);
    if (subs) {
        for (const cb of subs) {
            try {
                cb(marks);
            } catch (err) {
                console.warn('[examMarksStore] listener threw:', err);
            }
        }
    }
    return true;
}

export function addExamMark(lectureId: string, mark: ExamMark): 'saved' | 'duplicate' | 'failed' {
    const cur = getExamMarks(lectureId);
    // Dedupe within 2s window (double-press guard).
    if (
        cur.some(
            (m) => Math.abs(m.elapsedSec - mark.elapsedSec) < 2,
        )
    ) {
        return 'duplicate';
    }
    const next = [...cur, mark].sort((a, b) => a.elapsedSec - b.elapsedSec);
    return writeMarks(lectureId, next) ? 'saved' : 'failed';
}

/** A caption that started longer ago than this was not being spoken. */
const MAX_CAPTION_SEC = 30;

/**
 * The caption being spoken when a mark without text was made, however late
 * it appeared. Approximate: live caption times count from before the engine
 * and microphone were ready, so they run early by that start-up time and
 * the next sentence can be picked near a boundary.
 */
export function captionAtMark<T extends Pick<Subtitle, 'timestamp'>>(
    mark: ExamMark,
    subtitles: T[],
): T | undefined {
    if (mark.text) return undefined;
    let current: T | undefined;
    for (const sub of subtitles) {
        if (sub.timestamp <= mark.elapsedSec && (!current || sub.timestamp >= current.timestamp)) {
            current = sub;
        }
    }
    return current && mark.elapsedSec - current.timestamp <= MAX_CAPTION_SEC ? current : undefined;
}

export function removeExamMark(lectureId: string, elapsedSec: number): void {
    const cur = getExamMarks(lectureId);
    writeMarks(
        lectureId,
        cur.filter((m) => m.elapsedSec !== elapsedSec),
    );
}

export function subscribeExamMarks(
    lectureId: string,
    cb: Listener,
): () => void {
    if (!listeners.has(lectureId)) {
        listeners.set(lectureId, new Set());
    }
    listeners.get(lectureId)!.add(cb);
    return () => {
        const subs = listeners.get(lectureId);
        if (subs) {
            subs.delete(cb);
            if (subs.size === 0) listeners.delete(lectureId);
        }
    };
}
