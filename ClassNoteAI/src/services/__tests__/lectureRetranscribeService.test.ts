/**
 * 從已存的錄音重新產生字幕：補回「錄音完整、字幕不完整」的課堂。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
import {
    ASR_ENGINE_STUCK_MESSAGE,
    acquireAsr,
    asrOwner,
    isAsrEngineStuck,
    releaseAsr,
    resetAsrExclusiveForTest,
} from '../asrExclusive';
import { isTranscriptMarkedIncomplete, markTranscriptIncomplete } from '../transcriptRepairFlag';
import { transcriptRepairHint } from '../lectureRetranscribeService';

const order: string[] = [];
type SavedRow = { id: string; timestamp: number; text_en: string; lecture_id: string };
const replace = { fail: null as Error | null, calls: [] as Array<{ lectureId: string; subtitles: SavedRow[] }> };
beforeEach(() => {
    fileBytes = wavBytes(25);
    pushed.length = 0;
    order.length = 0;
    asr.failAt = -1;
    storage.lecture = { id: 'lec', audio_path: '/audio/lecture_lec.wav', duration: 25 };
    storage.saved = [];
    session.status = 'idle';
    replace.fail = null;
    replace.calls = [];
    resetAsrExclusiveForTest();
    localStorage.clear();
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
    invoke.mockImplementation(async (cmd: string, args?: { lectureId: string; subtitles: SavedRow[] }) => {
        order.push(cmd);
        if (cmd === 'replace_lecture_subtitles') {
            if (replace.fail) throw replace.fail;
            replace.calls.push(args!);
        }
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
    it('把整段錄音重新辨識，轉完才用一次交易把舊字幕換成新的', async () => {
        const progress: number[] = [];
        markTranscriptIncomplete('lec');

        const result = await retranscribeLecture('lec', (p) => progress.push(p.fraction));

        // 25 秒的 48 kHz 錄音 → 三塊（10+10+5 秒），都轉成 16 kHz 再送辨識。
        expect(pushed).toEqual([160000, 160000, 80000]);
        expect(result).toEqual({ segmentCount: 2, durationSec: 25 });
        // 只有一次「整堂更換」的呼叫：沒有先刪再存的兩段式，也不經過一般的存字幕。
        expect(order).toEqual(['replace_lecture_subtitles']);
        expect(storage.saved).toEqual([]);
        expect(replace.calls[0].lectureId).toBe('lec');
        expect(isTranscriptMarkedIncomplete('lec')).toBe(false);
        expect(replace.calls[0].subtitles.map((r) => [r.id, r.timestamp, r.text_en, r.lecture_id])).toEqual([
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

describe('第六輪審查的反例', () => {
    it('更換字幕那一步失敗：錯誤照實回報，沒有任何「先刪掉舊字幕」的呼叫，標記也留著', async () => {
        replace.fail = new Error('disk full');
        markTranscriptIncomplete('lec');

        await expect(retranscribeLecture('lec')).rejects.toThrow('disk full');

        // 舊字幕的去留完全交給後端那一次交易（Rust 測試驗證失敗會還原）；
        // 前端不能自己先刪。
        expect(order).toEqual(['replace_lecture_subtitles']);
        expect(order).not.toContain('delete_subtitles_by_lecture');
        expect(storage.saved).toEqual([]);
        expect(isTranscriptMarkedIncomplete('lec')).toBe(true);
        expect(asrOwner()).toBeNull();
    });

    it('連按兩次：只有一個會進去，另一個馬上被擋下', async () => {
        const results = await Promise.allSettled([retranscribeLecture('lec'), retranscribeLecture('lec')]);
        expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
        const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
        expect(String(rejected.reason)).toContain('正在重新產生字幕');
        // 引擎只被餵了一輪（三塊），不是兩輪交錯。
        expect(pushed).toEqual([160000, 160000, 80000]);
        expect(replace.calls).toHaveLength(1);
    });

    it('每一條離開的路都會放掉鎖：成功、辨識失敗、沒有錄音檔、錄音中被擋', async () => {
        await retranscribeLecture('lec');
        expect(asrOwner()).toBeNull();

        asr.failAt = pushed.length + 1;
        await expect(retranscribeLecture('lec')).rejects.toThrow('engine crashed');
        expect(asrOwner()).toBeNull();

        storage.lecture = { id: 'lec', audio_path: null };
        await expect(retranscribeLecture('lec')).rejects.toThrow('沒有錄音檔');
        expect(asrOwner()).toBeNull();

        session.status = 'stopping';
        await expect(retranscribeLecture('lec')).rejects.toThrow('錄音進行中');
        expect(asrOwner()).toBeNull();
    });

    it('錄音占著辨識引擎時不能重轉，而且不會搶走錄音的鎖', async () => {
        expect(acquireAsr('recording', 'other')).toBe(true);
        await expect(retranscribeLecture('lec')).rejects.toThrow('錄音進行中');
        expect(asrOwner()).toBe('recording');
        expect(pushed).toEqual([]);
        releaseAsr('recording');
    });

    it('重轉進行中，retranscribingLectureId 回報是哪一堂', async () => {
        let seen: string | null = null;
        const original = asr.onPush;
        asr.onPush = (total) => {
            seen = retranscribingLectureId();
            original(total);
        };
        await retranscribeLecture('lec');
        expect(seen).toBe('lec');
        expect(retranscribingLectureId()).toBeNull();
    });
});

describe('transcriptRepairHint', () => {
    const live = (last: number) => [{ id: 'sub-lec-1', lecture_id: 'lec', timestamp: last }];

    it('尾端缺一大段：回報少了幾秒', () => {
        expect(transcriptRepairHint('lec', 2434, live(1726), true)).toEqual({ kind: 'tail', missingSec: 708 });
    });

    it('字幕看起來到結尾，但結束時標記過沒轉完：仍然提示', () => {
        expect(transcriptRepairHint('lec', 2434, live(2420), true)).toBeNull();
        markTranscriptIncomplete('lec');
        expect(transcriptRepairHint('lec', 2434, live(2420), true)).toEqual({ kind: 'flag' });
    });

    it('完全沒有字幕：錄音再短也提示，例如中斷後還原的 55 秒錄音', () => {
        expect(transcriptRepairHint('lec', 55, [], true)).toEqual({ kind: 'tail', missingSec: 55 });
        expect(transcriptRepairHint('lec', 59.6, [], true)).toEqual({ kind: 'tail', missingSec: 60 });
    });

    it('有字幕的短錄音照舊：句尾的空檔不提示', () => {
        expect(transcriptRepairHint('lec', 55, live(3), true)).toBeNull();
    });

    it('完全沒有字幕，但沒有錄音或長度未知：不提示', () => {
        expect(transcriptRepairHint('lec', 55, [], false)).toBeNull();
        expect(transcriptRepairHint('lec', undefined, [], true)).toBeNull();
        expect(transcriptRepairHint('lec', 0, [], true)).toBeNull();
    });

    it('沒有錄音就沒有東西可以補', () => {
        markTranscriptIncomplete('lec');
        expect(transcriptRepairHint('lec', 2434, live(10), false)).toBeNull();
    });
});

describe('第七輪審查的反例：引擎卡住時鎖一定要放', () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it('補字幕失敗後收尾卡住：有期限，到期就放鎖，不會永遠不能錄音', async () => {
        vi.useFakeTimers();
        const { asrPipeline } = await import('../streaming/asrPipeline');
        let finish!: () => void;
        vi.mocked(asrPipeline.stop).mockImplementationOnce(() => new Promise<void>((r) => { finish = r; }));
        asr.failAt = 1; // 第一塊就出錯 → 進清理 → 清理的收尾不回來

        const task = retranscribeLecture('lec').catch((e) => e as Error);
        await vi.advanceTimersByTimeAsync(59_000);
        expect(asrOwner()).toBe('retranscribe'); // 還在期限內
        await vi.advanceTimersByTimeAsync(10_000);

        expect(asrOwner()).toBeNull(); // 期限到：鎖放掉
        expect(String(await task)).toContain('engine crashed'); // 使用者看到的是原本的失敗原因
        // 引擎還被那個沒回來的收尾占著：標記卡住，讓開始錄音時明講。
        expect(isAsrEngineStuck()).toBe(true);
        await expect(retranscribeLecture('lec')).rejects.toThrow('字幕引擎沒有回應');
        expect(asrOwner()).toBeNull();

        // 那個呼叫後來自己回來了：標記自動解除，又可以正常使用。
        finish();
        await vi.advanceTimersByTimeAsync(0);
        expect(isAsrEngineStuck()).toBe(false);
        asr.failAt = -1;
        pushed.length = 0;
        const again = retranscribeLecture('lec');
        await vi.advanceTimersByTimeAsync(31_000); // 等譯文那一步最多 30 秒
        await expect(again).resolves.toMatchObject({ segmentCount: 2 });
    });

    it('審查原本的寫法：推進 21 分鐘後鎖不能還被占著', async () => {
        vi.useFakeTimers();
        const { asrPipeline } = await import('../streaming/asrPipeline');
        let finish!: () => void;
        vi.mocked(asrPipeline.stop).mockImplementationOnce(() => new Promise<void>((r) => { finish = r; }));
        asr.failAt = 1;
        const task = retranscribeLecture('lec').catch(() => undefined);
        await vi.advanceTimersByTimeAsync(21 * 60_000);
        const held = asrOwner();
        finish();
        await task;
        expect(held).toBeNull();
    });

    it('正常流程的每一步也有期限：開辨識段、送聲音、收尾卡住都會結束並放鎖', async () => {
        vi.useFakeTimers();
        const { asrPipeline } = await import('../streaming/asrPipeline');
        const never = () => new Promise<never>(() => undefined);

        vi.mocked(asrPipeline.start).mockImplementationOnce(never);
        let task = retranscribeLecture('lec').catch((e) => e as Error);
        await vi.advanceTimersByTimeAsync(121_000);
        expect(String(await task)).toContain('字幕引擎沒有回應');
        expect(asrOwner()).toBeNull();
        expect(order).toEqual([]); // 舊字幕沒被動
        resetAsrExclusiveForTest();

        vi.mocked(asrPipeline.pushAudio).mockImplementationOnce(never);
        task = retranscribeLecture('lec').catch((e) => e as Error);
        await vi.advanceTimersByTimeAsync(121_000);
        expect(String(await task)).toContain('字幕引擎沒有回應');
        expect(asrOwner()).toBeNull();
        expect(order).toEqual([]);
        resetAsrExclusiveForTest();

        vi.mocked(asrPipeline.stop).mockImplementationOnce(never);
        task = retranscribeLecture('lec').catch((e) => e as Error);
        await vi.advanceTimersByTimeAsync(61_000);
        expect(String(await task)).toContain('字幕引擎沒有回應');
        expect(asrOwner()).toBeNull();
        expect(order).toEqual([]); // 收尾沒完成就不換字幕
    });

    it('給使用者看的訊息講清楚要做什麼', () => {
        expect(ASR_ENGINE_STUCK_MESSAGE).toBe('字幕引擎沒有回應，請重新開啟 App 後再錄音。');
    });
});
