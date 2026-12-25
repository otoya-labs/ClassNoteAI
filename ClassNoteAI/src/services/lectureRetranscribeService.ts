/**
 * 從已存的錄音重新產生整堂字幕。
 *
 * 用在「錄音完整、字幕不完整」的課堂：結束錄音時電腦太忙，最後一段來不及
 * 轉成字幕；或是字幕轉到一半 App 被關掉。錄音檔本身是完整的，所以把它
 * 從頭再辨識一次就能補回來。
 *
 * 做法：分段讀 WAV（一次 10 秒，不整個載入）→ 轉成辨識要的 16 kHz →
 * 送進和錄音時同一個辨識管線。全部轉完才用新字幕換掉舊的；中途失敗或
 * 取消，舊字幕原封不動。
 */

import { invoke } from '@tauri-apps/api/core';
import { AudioProcessor } from '../utils/audioProcessor';
import {
    ASR_ENGINE_STUCK_MESSAGE,
    acquireAsr,
    asrOwner,
    asrOwnerDetail,
    isAsrEngineStuck,
    markAsrEngineStuck,
    releaseAsr,
} from './asrExclusive';
import { authService } from './authService';
import { clearTranscriptIncomplete, isTranscriptMarkedIncomplete } from './transcriptRepairFlag';
import { parseWavHeader, pcm16ToMonoFloat } from '../utils/wavFile';
import { storageService } from './storageService';
import { asrPipeline } from './streaming/asrPipeline';
import { subtitleStream } from './streaming/subtitleStream';
import { translationPipeline } from './streaming/translationPipeline';
import type { Subtitle } from '../types';

const CHUNK_SECONDS = 10;
/**
 * 每個引擎呼叫的期限。正常情況：開辨識段幾秒內（第一次要載入模型）、10 秒的
 * 聲音在很忙的電腦上也只要幾秒到十幾秒。超過這些就當引擎卡住，不再等。
 */
const ENGINE_START_TIMEOUT_MS = 120_000;
const ENGINE_PUSH_TIMEOUT_MS = 120_000;
const ENGINE_STOP_TIMEOUT_MS = 60_000;
const FILE_CLOSE_TIMEOUT_MS = 5_000;

/** 等一個引擎呼叫，最多等 ms；逾時就登記「引擎卡住」並丟出說明。 */
async function boundedEngineCall<T>(call: Promise<T>, ms: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
        return await Promise.race([
            call,
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => {
                    markAsrEngineStuck(call);
                    reject(new Error(ASR_ENGINE_STUCK_MESSAGE.replace('後再錄音', '後再試')));
                }, ms);
            }),
        ]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}
/** 字幕比錄音短超過這麼多，才提示可以補。句子間本來就有空檔，太小會誤報。 */
export const TRANSCRIPT_GAP_NOTICE_SEC = 60;

export interface RetranscribeProgress {
    /** 0–1：已辨識的錄音比例。 */
    fraction: number;
    segments: number;
}

export interface RetranscribeResult {
    segmentCount: number;
    durationSec: number;
}

/** 重新產生的字幕用這個開頭的編號，用來認出「這堂已經整堂重轉過」。 */
const rebuiltIdPrefix = (lectureId: string) => `sub-${lectureId}-r`;

/**
 * 錄音尾端有多少秒沒有字幕；不到門檻、沒有錄音或長度未知時回 0。
 * 完全沒有字幕時不看門檻，回整段錄音的長度。
 *
 * 已經整堂重轉過的課堂一律回 0：重轉之後尾端還是沒有字幕，代表那段本來
 * 就沒有人講話，再提示一次只會讓使用者白等。
 */
export function untranscribedTailSec(
    durationSec: number | undefined,
    subtitles: ReadonlyArray<Pick<Subtitle, 'timestamp'> & { id?: string; lecture_id?: string }>,
    hasAudio: boolean,
): number {
    if (!hasAudio || !durationSec || durationSec <= 0) return 0;
    // 一句都沒有就不是句尾的空檔，錄音再短也該能補（例如中斷後還原的錄音）。
    if (subtitles.length === 0) return Math.max(1, Math.round(durationSec));
    if (subtitles.some((s) => s.id && s.lecture_id && s.id.startsWith(rebuiltIdPrefix(s.lecture_id)))) {
        return 0;
    }
    const last = subtitles.reduce((max, s) => Math.max(max, s.timestamp), 0);
    // 舊資料的 timestamp 可能是絕對時間，無法和長度比較。
    if (last >= 1_000_000_000) return 0;
    const gap = durationSec - last;
    return gap >= TRANSCRIPT_GAP_NOTICE_SEC ? Math.round(gap) : 0;
}

/** 正在重新轉錄的課堂；沒有就是 null。 */
export function retranscribingLectureId(): string | null {
    return asrOwner() === 'retranscribe' ? asrOwnerDetail() : null;
}

/**
 * 回放頁要不要提示「可以補上字幕」，以及原因。
 * 'tail'＝錄音尾端有一大段沒有字幕；'flag'＝結束錄音時字幕沒轉完（可能只少幾句）。
 */
export function transcriptRepairHint(
    lectureId: string,
    durationSec: number | undefined,
    subtitles: ReadonlyArray<Pick<Subtitle, 'timestamp'> & { id?: string; lecture_id?: string }>,
    hasAudio: boolean,
): { kind: 'tail'; missingSec: number } | { kind: 'flag' } | null {
    if (!hasAudio) return null;
    const missingSec = untranscribedTailSec(durationSec, subtitles, hasAudio);
    if (missingSec > 0) return { kind: 'tail', missingSec };
    return isTranscriptMarkedIncomplete(lectureId) ? { kind: 'flag' } : null;
}

export async function retranscribeLecture(
    lectureId: string,
    onProgress?: (progress: RetranscribeProgress) => void,
): Promise<RetranscribeResult> {
    // 之前有呼叫卡在引擎裡還沒回來：再排一個進去也不會動，直接說明。
    if (isAsrEngineStuck()) {
        throw new Error(ASR_ENGINE_STUCK_MESSAGE.replace('後再錄音', '後再試'));
    }
    // 鎖要在第一個 await 之前拿：連按兩次時第二次在這裡就被擋下。
    if (!acquireAsr('retranscribe', lectureId)) {
        throw new Error(
            asrOwner() === 'recording'
                ? '錄音進行中，結束錄音後才能重新產生字幕。'
                : '另一堂課正在重新產生字幕，請等它完成。',
        );
    }
    const rows: Subtitle[] = [];
    const byId = new Map<string, Subtitle>();
    let sessionId: string | null = null;
    let unsubscribe: (() => void) | null = null;
    let file: { close: () => Promise<void> } | null = null;
    let started = false;

    try {
        // 錄音服務自己也會拿這把鎖；這裡再看一次狀態，擋掉「正在儲存」的那幾秒。
        const { recordingSessionService } = await import('./recordingSessionService');
        const recording = recordingSessionService.getState().status;
        if (recording === 'recording' || recording === 'paused' || recording === 'stopping') {
            throw new Error('錄音進行中，結束錄音後才能重新產生字幕。');
        }

        const lecture = await storageService.getLecture(lectureId);
        if (!lecture?.audio_path) throw new Error('這堂課沒有錄音檔，無法重新產生字幕。');
        if (!/\.wav$/i.test(lecture.audio_path)) {
            throw new Error('目前只能從 App 自己錄下的 WAV 重新產生字幕。');
        }

        const { open, SeekMode } = await import('@tauri-apps/plugin-fs');
        const handle = await open(lecture.audio_path, { read: true });
        file = handle;
        const fileBytes = (await handle.stat()).size;
        const head = new Uint8Array(Math.min(4096, fileBytes));
        await handle.read(head);
        const format = parseWavHeader(head, fileBytes);
        const frameBytes = format.channels * 2;
        const chunkBytes = format.sampleRate * CHUNK_SECONDS * frameBytes;
        const durationSec = format.dataBytes / frameBytes / format.sampleRate;

        unsubscribe = subtitleStream.subscribe((event) => {
            if (event.kind === 'session_started') {
                sessionId = event.sessionId;
                return;
            }
            if (!sessionId || !('sessionId' in event) || event.sessionId !== sessionId) return;
            if (event.kind === 'sentence_committed') {
                const row: Subtitle = {
                    id: `${rebuiltIdPrefix(lectureId)}${rows.length}`,
                    lecture_id: lectureId,
                    // 相對於錄音開頭的秒數，和錄音時存的字幕同一種時間。
                    timestamp: event.audioStartSec,
                    text_en: event.textEn,
                    type: 'rough',
                    source: 'live',
                    speaker_role: event.speakerRole,
                    speaker_id: event.speakerId,
                    created_at: new Date().toISOString(),
                };
                rows.push(row);
                byId.set(event.id, row);
            } else if (event.kind === 'translation_ready') {
                const row = byId.get(event.id);
                if (row) row.text_zh = event.textZh;
            }
        });

        await boundedEngineCall(asrPipeline.start(), ENGINE_START_TIMEOUT_MS);
        started = true;

        const processor = new AudioProcessor(16000);
        let offset = format.dataOffset;
        const end = format.dataOffset + format.dataBytes;
        while (offset < end) {
            const want = Math.min(chunkBytes, end - offset);
            const bytes = new Uint8Array(want);
            await handle.seek(offset, SeekMode.Start);
            let got = 0;
            while (got < want) {
                const n = await handle.read(bytes.subarray(got));
                if (!n) break;
                got += n;
            }
            if (got < frameBytes) break;
            offset += got;
            const mono = pcm16ToMonoFloat(bytes.subarray(0, got - (got % frameBytes)), format.channels);
            await boundedEngineCall(
                asrPipeline.pushAudio(processor.convertToWhisperFormat(mono, format.sampleRate, 1)),
                ENGINE_PUSH_TIMEOUT_MS,
            );
            onProgress?.({
                fraction: Math.min(1, (offset - format.dataOffset) / format.dataBytes),
                segments: rows.length,
            });
        }

        await boundedEngineCall(asrPipeline.stop(), ENGINE_STOP_TIMEOUT_MS);
        started = false;
        // 翻譯是加分項：等一下讓最後幾句的譯文回來，等不到也不擋。
        await Promise.race([
            translationPipeline.awaitDrain(),
            new Promise<void>((resolve) => setTimeout(resolve, 30_000)),
        ]).catch(() => undefined);

        if (rows.length === 0) {
            throw new Error('這段錄音沒有辨識出任何字幕，原本的字幕沒有更動。');
        }

        // 全部轉完才換，而且是後端一次交易：刪舊的、存新的要嘛都成功，
        // 要嘛都不發生。存到一半失敗或 App 被關掉，舊字幕原封不動。
        const userId = authService.getUser()?.username || 'default_user';
        await invoke('replace_lecture_subtitles', { lectureId, subtitles: rows, userId });
        clearTranscriptIncomplete(lectureId);
        onProgress?.({ fraction: 1, segments: rows.length });
        return { segmentCount: rows.length, durationSec };
    } finally {
        // 清理的每一步都有期限，而且不管清理成不成功，鎖一定放：清理卡住
        // 不能變成「之後都不能錄音」。引擎若真的卡住，boundedEngineCall 已經
        // 登記過，開始錄音時會明講要重開 App，不會和還活著的舊辨識段混在一起。
        try {
            unsubscribe?.();
            // 引擎已經卡住時不再排一個收尾進去（只會排在卡住的那個後面一起等）。
            if (started && !isAsrEngineStuck()) {
                await boundedEngineCall(asrPipeline.stop(), ENGINE_STOP_TIMEOUT_MS).catch(() => undefined);
            }
            if (file) {
                await Promise.race([
                    file.close().catch(() => undefined),
                    new Promise<void>((resolve) => setTimeout(resolve, FILE_CLOSE_TIMEOUT_MS)),
                ]);
            }
        } finally {
            releaseAsr('retranscribe');
        }
    }
}
