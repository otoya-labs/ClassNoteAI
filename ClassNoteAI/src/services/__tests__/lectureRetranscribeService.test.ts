/**
 * 從已存的錄音重新產生字幕：補回「錄音完整、字幕不完整」的課堂。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke as invokeRaw } from '@tauri-apps/api/core';

const invoke = invokeRaw as unknown as ReturnType<typeof vi.fn>;

// ── 假的 WAV 檔（48 kHz 單聲道，內容不重要）────────────────────────────
function wavBytes(seconds: number, sampleRate = 48000): Uint8Array {
    const dataBytes = seconds * sampleRate * 2;
    const bytes = new Uint8Array(44 + dataBytes);
    const view = new DataView(bytes.buffer);
    const put = (o: number, t: string) => [...t].forEach((c, i) => view.setUint8(o + i, c.charCodeAt(0)));
    put(0, 'RIFF'); put(8, 'WAVE'); put(12, 'fmt ');
    view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true); view.setUint16(34, 16, true);
    put(36, 'data'); view.setUint32(40, dataBytes, true);
    return bytes;
}

let fileBytes = wavBytes(25);
vi.mock('@tauri-apps/plugin-fs', () => ({
    SeekMode: { Start: 0 },
    open: vi.fn(async () => {
        let pos = 0;
        return {
            stat: async () => ({ size: fileBytes.length }),
            seek: async (offset: number) => { pos = offset; return pos; },
            read: async (buf: Uint8Array) => {
                const n = Math.min(buf.length, fileBytes.length - pos);
                if (n <= 0) return null;
                buf.set(fileBytes.subarray(pos, pos + n));
                pos += n;
                return n;
            },
            close: async () => undefined,
        };
    }),
}));

const pushed: number[] = [];
const asr = {
    failAt: -1,
    onPush: (_total: number) => {},
};
vi.mock('../streaming/asrPipeline', () => ({
    asrPipeline: {
        start: vi.fn(async () => {
            const { subtitleStream } = await import('../streaming/subtitleStream');
            subtitleStream.emit({ kind: 'session_started', sessionId: 'rt', sampleRate: 16000, language: 'en' });
        }),
        pushAudio: vi.fn(async (pcm: Int16Array) => {
            pushed.push(pcm.length);
            if (asr.failAt === pushed.length) throw new Error('engine crashed');
            asr.onPush(pushed.reduce((a, b) => a + b, 0));
        }),
        stop: vi.fn(async () => undefined),
        getBacklogSec: () => 0,
    },
}));
vi.mock('../streaming/translationPipeline', () => ({
    translationPipeline: { awaitDrain: vi.fn(async () => undefined) },
}));

const storage = {
    lecture: { id: 'lec', audio_path: '/audio/lecture_lec.wav', duration: 25 } as Record<string, unknown> | null,
    saved: [] as Array<Array<{ id: string; timestamp: number; text_en: string; lecture_id: string }>>,
};
vi.mock('../storageService', () => ({
    storageService: {
        getLecture: vi.fn(async () => storage.lecture),
        saveSubtitles: vi.fn(async (rows: never) => { storage.saved.push(rows); }),
    },
}));
const session = { status: 'idle' };
vi.mock('../recordingSessionService', () => ({
    recordingSessionService: { getState: () => session },
}));

import {
    retranscribeLecture,
    retranscribingLectureId,
    untranscribedTailSec,
} from '../lectureRetranscribeService';
import { subtitleStream } from '../streaming/subtitleStream';

const order: string[] = [];
beforeEach(() => {
    fileBytes = wavBytes(25);
    pushed.length = 0;
    order.length = 0;
    asr.failAt = -1;
    storage.lecture = { id: 'lec', audio_path: '/audio/lecture_lec.wav', duration: 25 };
    storage.saved = [];
    session.status = 'idle';
    // 每送進 10 秒的聲音就定稿一句。
    let committed = 0;
    asr.onPush = (totalSamples) => {
        const sec = totalSamples / 16000;
        while (committed < Math.floor(sec / 10)) {
            subtitleStream.emit({
                kind: 'sentence_committed', id: `e${committed}`, sessionId: 'rt',
                audioStartSec: committed * 10, audioEndSec: committed * 10 + 9,
                wallClockMs: 0, textEn: `Sentence ${committed}.`, speakerRole: 'unknown',
            });
            committed += 1;
        }
    };
    invoke.mockImplementation(async (cmd: string) => {
        if (cmd === 'delete_subtitles_by_lecture') order.push('delete');
        return null;
    });
});

describe('untranscribedTailSec', () => {
    const subs = (last: number) => [{ timestamp: 3 }, { timestamp: last }];

    it('字幕跟到錄音結尾附近就不提示', () => {
        expect(untranscribedTailSec(2434, subs(2410), true)).toBe(0);
        expect(untranscribedTailSec(2434, subs(2380), true)).toBe(0);
    });

    it('錄音比字幕長一分鐘以上才提示，並回報少了幾秒', () => {
        // 實測案例：錄音 2434 秒，字幕只到 1726 秒。
        expect(untranscribedTailSec(2434, subs(1726), true)).toBe(708);
        expect(untranscribedTailSec(600, [], true)).toBe(600);
    });

    it('整堂重轉過的課堂不再提示（尾端還是沒字幕＝那段本來就沒人講話）', () => {
        const rebuilt = [
            { id: 'sub-lec-r0', lecture_id: 'lec', timestamp: 3 },
            { id: 'sub-lec-r253', lecture_id: 'lec', timestamp: 2178 },
        ];
        expect(untranscribedTailSec(2434, rebuilt, true)).toBe(0);
        // 錄音時存的字幕（編號沒有 r）照常判斷。
        const live = [{ id: 'sub-lec-177', lecture_id: 'lec', timestamp: 1726 }];
        expect(untranscribedTailSec(2434, live, true)).toBe(708);
    });

    it('沒有錄音、長度未知或舊格式的絕對時間都不提示', () => {
        expect(untranscribedTailSec(2434, subs(1726), false)).toBe(0);
        expect(untranscribedTailSec(0, subs(10), true)).toBe(0);
        expect(untranscribedTailSec(undefined, subs(10), true)).toBe(0);
        expect(untranscribedTailSec(2434, subs(1_798_000_000), true)).toBe(0);
    });
});

describe('retranscribeLecture', () => {
    it('把整段錄音重新辨識，轉完才用新字幕換掉舊的', async () => {
        const progress: number[] = [];
        const saveSpy = (await import('../storageService')).storageService.saveSubtitles as ReturnType<typeof vi.fn>;
        saveSpy.mockImplementationOnce(async (rows: never) => { order.push('save'); storage.saved.push(rows); });

        const result = await retranscribeLecture('lec', (p) => progress.push(p.fraction));

        // 25 秒的 48 kHz 錄音 → 三塊（10+10+5 秒），都轉成 16 kHz 再送辨識。
        expect(pushed).toEqual([160000, 160000, 80000]);
        expect(result).toEqual({ segmentCount: 2, durationSec: 25 });
        expect(order).toEqual(['delete', 'save']);
        expect(storage.saved[0].map((r) => [r.id, r.timestamp, r.text_en, r.lecture_id])).toEqual([
            ['sub-lec-r0', 0, 'Sentence 0.', 'lec'],
            ['sub-lec-r1', 10, 'Sentence 1.', 'lec'],
        ]);
        expect(progress[progress.length - 1]).toBe(1);
        expect(retranscribingLectureId()).toBeNull();
    });

    it('辨識中途失敗：舊字幕不動（不刪也不存）', async () => {
        asr.failAt = 2;
        await expect(retranscribeLecture('lec')).rejects.toThrow('engine crashed');
        expect(order).toEqual([]);
        expect(storage.saved).toEqual([]);
        expect(retranscribingLectureId()).toBeNull();
    });

    it('一句都沒辨識出來：不清掉原本的字幕', async () => {
        asr.onPush = () => {};
        await expect(retranscribeLecture('lec')).rejects.toThrow('沒有辨識出任何字幕');
        expect(order).toEqual([]);
    });

    it('錄音進行中不能做（共用同一個辨識引擎）', async () => {
        session.status = 'recording';
        await expect(retranscribeLecture('lec')).rejects.toThrow('錄音進行中');
        expect(pushed).toEqual([]);
    });

    it('沒有錄音檔的課堂直接說明原因', async () => {
        storage.lecture = { id: 'lec', audio_path: null };
        await expect(retranscribeLecture('lec')).rejects.toThrow('沒有錄音檔');
    });
});
