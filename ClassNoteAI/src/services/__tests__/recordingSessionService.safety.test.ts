/**
 * recordingSessionService × 安全閥：忘記按停止時自動結束並儲存。
 *
 * 判斷邏輯本身在 recordingSessionSafetyService.test.ts；這裡測接線：
 * 自動結束真的走完儲存流程、時數上限讀設定、暫停的時間不計入。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { recordingSessionService } from '../recordingSessionService';
import { subtitleStream } from '../streaming/subtitleStream';
import { recordingSessionSafetyService } from '../recordingSessionSafetyService';
import { translationPipeline } from '../streaming/translationPipeline';
import {
    acquireAsr,
    asrOwner,
    isAsrEngineStuck,
    markAsrEngineStuck,
    releaseAsr,
    resetAsrExclusiveForTest,
} from '../asrExclusive';
import { isTranscriptMarkedIncomplete } from '../transcriptRepairFlag';

// 模擬數十分鐘到數小時的計時器跳動，機器忙的時候會超過預設的 5 秒。
vi.setConfig({ testTimeout: 60_000 });

const backlog = { sec: 0 };
const capture: { sec: number | null } = { sec: null };

const mockRecorderInstance = {
    openStream: vi.fn(async () => undefined),
    onChunk: vi.fn(),
    enablePersistence: vi.fn(),
    start: vi.fn(async () => undefined),
    pause: vi.fn(),
    resume: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    getInputDeviceInfo: vi.fn(() => null),
    getRecordingInfo: vi.fn(() =>
        capture.sec === null ? null : { duration: capture.sec, sampleRate: 48_000, chunks: 1 },
    ),
    finalizeToDisk: vi.fn(async (path: string) => path),
    mediaStream: null as unknown,
};

vi.mock('../audioRecorder', () => ({
    AudioRecorder: class MockAudioRecorder {
        constructor() {
            return mockRecorderInstance;
        }
    },
}));

vi.mock('../transcriptionService', () => ({
    transcriptionService: {
        detachSubtitleBridge: vi.fn(),
        setLectureId: vi.fn(),
        start: vi.fn(async () => undefined),
        stop: vi.fn(async () => undefined),
        pause: vi.fn(),
        resume: vi.fn(),
        addAudioChunk: vi.fn(),
        clear: vi.fn(),
        getBacklogSec: vi.fn(() => backlog.sec),
    },
}));

vi.mock('../subtitleService', () => ({
    subtitleService: {
        getSegments: vi.fn(() => []),
        getCurrentText: vi.fn(() => ''),
        subscribe: vi.fn(() => () => undefined),
        clear: vi.fn(),
    },
}));

// 背景索引不是這裡要測的；給一個立刻成功的替身。
vi.mock('../ragService', () => ({
    ragService: { indexLecture: vi.fn(async () => ({ success: true })) },
}));

const toastShown: Array<{ message: string; detail?: string; durationMs?: number }> = [];
vi.mock('../toastService', () => ({
    toastService: {
        show: vi.fn((opts: { message: string; detail?: string; durationMs?: number }) => {
            toastShown.push(opts);
            return 1;
        }),
        warning: vi.fn(),
        success: vi.fn(),
        error: vi.fn(),
        info: vi.fn(),
    },
}));

const storageState: {
    settings: unknown;
    savedLectures: Array<{ status?: string; duration?: number; audio_path?: string }>;
} = { settings: {}, savedLectures: [] };
vi.mock('../storageService', () => ({
    storageService: {
        getAppSettings: vi.fn(async () => storageState.settings),
        saveSubtitles: vi.fn(async () => undefined),
        saveLecture: vi.fn(async (lecture: { status?: string }) => {
            storageState.savedLectures.push(lecture);
        }),
        getLecture: vi.fn(async () => ({ id: 'l', title: '演算法', status: 'recording' })),
        getSubtitles: vi.fn(async () => []),
    },
}));

const MIN = 60_000;
const HOUR = 60 * MIN;

const speak = () =>
    subtitleStream.emit({ kind: 'partial_text', sessionId: 's', text: 'hello', audioEndSec: 1 });

/**
 * 推進假時鐘。幾小時的錄音會跳幾萬次計時器，用同步推進才不會拖慢測試；
 * 推完再讓出一次，讓計時器觸發的非同步流程（自動結束）開始跑。
 */
async function advance(ms: number): Promise<void> {
    vi.advanceTimersByTime(ms);
    await vi.advanceTimersByTimeAsync(0);
}

/** 有人一直在講課：每 10 分鐘出一次字幕，總共推進 ms。 */
async function lectureFor(ms: number): Promise<void> {
    for (let done = 0; done < ms; done += 10 * MIN) {
        await advance(Math.min(10 * MIN, ms - done));
        speak();
    }
}

/**
 * 等儲存流程跑完。
 *
 * 儲存流程裡有真的動態載入（讀檔、轉譯），花的是真實時間，快慢看機器；
 * 流程裡的逾時與輪詢則走假時鐘。所以這裡用真實時間當期限（最多 20 秒），
 * 假時鐘只照「真實時間的 5 倍」慢慢推：
 *   - 之前用固定輪數（400 輪），在慢的機器上（GitHub 的 Ubuntu、Node 20）
 *     動態載入還沒回來輪數就用完，測試在「儲存中」就往下斷言，沒跑完的
 *     儲存還會漏到下一個測試（看起來像存了兩次）。
 *   - 也不能每輪都推假時鐘：等載入的那段真實時間裡會推過 120 秒的存檔逾時。
 *     5 倍 × 20 秒 = 最多 100 秒，碰不到。
 */
async function untilStopped(): Promise<void> {
    const startedAt = performance.now();
    let credited = 0;
    while (recordingSessionService.getState().status !== 'stopped') {
        const realElapsed = performance.now() - startedAt;
        if (realElapsed > 20_000) {
            throw new Error(
                `儲存流程 20 秒內沒有跑完（停在 ${recordingSessionService.getState().stopPhase ?? '未知'}）`,
            );
        }
        const due = Math.floor(realElapsed * 5) - credited;
        credited += Math.max(0, due);
        await vi.advanceTimersByTimeAsync(Math.max(0, due));
        await new Promise<void>((resolve) => setImmediate(resolve));
    }
}

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    vi.setSystemTime(new Date('2026-01-01T09:00:00Z'));
    storageState.settings = {};
    storageState.savedLectures = [];
    backlog.sec = 0;
    capture.sec = null;
    toastShown.length = 0;
    mockRecorderInstance.finalizeToDisk.mockClear();
    mockRecorderInstance.start.mockClear();
    localStorage.clear();
    resetAsrExclusiveForTest();
    recordingSessionService.reset();
});

afterEach(async () => {
    // 還在儲存就等它跑完再重設，不讓沒跑完的流程漏到下一個測試。
    if (recordingSessionService.getState().status === 'stopping') {
        await untilStopped().catch(() => undefined);
    }
    recordingSessionService.reset();
    vi.useRealTimers();
});

describe('靜音太久', () => {
    it('30 分鐘沒人聲先詢問；60 秒沒回應就自動結束並把錄音存好', async () => {
        await recordingSessionService.start('c', 'l');

        await advance(30 * MIN - 1000);
        expect(recordingSessionService.getState().safetyPrompt).toBeUndefined();

        await advance(1000);
        const prompt = recordingSessionService.getState().safetyPrompt;
        expect(prompt?.kind).toBe('long_silence');
        expect(prompt?.deadlineMs).toBe(Date.now() + 60_000);
        expect(recordingSessionService.getState().status).toBe('recording');

        await advance(61_000);
        await untilStopped();
        const state = recordingSessionService.getState();
        expect(state.status).toBe('stopped');
        expect(state.stopPhase).toBe('done');
        expect(state.autoStopReason).toBe('long_silence');
        expect(state.safetyPrompt).toBeUndefined();

        // 真的走完儲存：音檔收尾成 WAV、課堂標為完成並帶上音檔路徑。
        expect(mockRecorderInstance.finalizeToDisk).toHaveBeenCalledTimes(1);
        expect(storageState.savedLectures).toHaveLength(1);
        expect(storageState.savedLectures[0].status).toBe('completed');
        expect(storageState.savedLectures[0].audio_path).toBeTruthy();

        // 使用者不在電腦前：通知要留著（durationMs 0 = 不自動消失）。
        const notice = toastShown.find((t) => t.message === '已自動結束錄音並儲存');
        expect(notice).toBeDefined();
        expect(notice?.durationMs).toBe(0);
        expect(notice?.detail).toContain('30 分鐘');
    });

    it('按「繼續錄音」就收起詢問、繼續錄，之後再靜音 30 分鐘才會再問', async () => {
        await recordingSessionService.start('c', 'l');
        await advance(30 * MIN);
        expect(recordingSessionService.getState().safetyPrompt).toBeDefined();

        recordingSessionService.keepRecordingAfterSilencePrompt();
        expect(recordingSessionService.getState().safetyPrompt).toBeUndefined();

        await advance(29 * MIN);
        expect(recordingSessionService.getState().status).toBe('recording');
        expect(recordingSessionService.getState().safetyPrompt).toBeUndefined();

        await advance(MIN);
        expect(recordingSessionService.getState().safetyPrompt).toBeDefined();
    });

    it('詢問開著時使用者自己按結束：正常儲存，不算自動結束', async () => {
        await recordingSessionService.start('c', 'l');
        await advance(30 * MIN);
        expect(recordingSessionService.getState().safetyPrompt).toBeDefined();

        const stopping = recordingSessionService.stop();
        await untilStopped();
        await stopping;

        const state = recordingSessionService.getState();
        expect(state.status).toBe('stopped');
        expect(state.autoStopReason).toBeUndefined();
        expect(state.safetyPrompt).toBeUndefined();

        // 計時器已停：倒數時間過了也不會再觸發第二次結束。
        await advance(5 * MIN);
        expect(storageState.savedLectures).toHaveLength(1);
    });
});

describe('自動結束和手動結束同時發生', () => {
    it('倒數到的那一刻使用者也按了結束：只存一次，算使用者自己結束', async () => {
        await recordingSessionService.start('c', 'l');
        await advance(30 * MIN + 59_000); // 詢問開著，倒數剩 1 秒

        const manual = recordingSessionService.stop(); // 使用者按結束
        await advance(2_000); // 同一時間倒數也到了
        await untilStopped();
        await manual;

        expect(storageState.savedLectures).toHaveLength(1);
        expect(mockRecorderInstance.finalizeToDisk).toHaveBeenCalledTimes(1);
        expect(recordingSessionService.getState().autoStopReason).toBeUndefined();
        expect(toastShown.filter((t) => t.message === '已自動結束錄音並儲存')).toHaveLength(0);
    });

    it('自動結束已經在儲存時使用者又按結束：不會再存第二次', async () => {
        await recordingSessionService.start('c', 'l');
        await advance(30 * MIN);
        await advance(61_000); // 自動結束開始儲存
        expect(recordingSessionService.getState().autoStopReason).toBe('long_silence');

        const manual = recordingSessionService.stop();
        await untilStopped();
        await manual;

        expect(storageState.savedLectures).toHaveLength(1);
        expect(mockRecorderInstance.finalizeToDisk).toHaveBeenCalledTimes(1);
    });
});

describe('時數上限', () => {
    it('預設上限是 4 小時；讀不到設定也一樣，不會變成無上限', async () => {
        const start = vi.spyOn(recordingSessionSafetyService, 'start');

        await recordingSessionService.start('c', 'l');
        expect(start.mock.lastCall?.[0].config?.hardMaxMs).toBe(4 * HOUR);
        recordingSessionService.reset();

        storageState.settings = null;
        await recordingSessionService.start('c', 'l2');
        expect(start.mock.lastCall?.[0].config?.hardMaxMs).toBe(4 * HOUR);
        recordingSessionService.reset();

        storageState.settings = { recording: { maxDurationHours: 123 } };
        await recordingSessionService.start('c', 'l3');
        expect(start.mock.lastCall?.[0].config?.hardMaxMs).toBe(4 * HOUR);
        start.mockRestore();
    });

    it('設定改成 1 小時：到前 10 分鐘先提醒，滿 1 小時自動結束並儲存', async () => {
        storageState.settings = { recording: { maxDurationHours: 1 } };
        await recordingSessionService.start('c', 'l');

        await lectureFor(50 * MIN - 1000);
        expect(toastShown).toHaveLength(0);

        await advance(1000);
        expect(toastShown.map((t) => t.message)).toContain('再 10 分鐘會自動結束錄音');
        expect(recordingSessionService.getState().status).toBe('recording');

        speak();
        await advance(10 * MIN - 2000);
        expect(recordingSessionService.getState().status).toBe('recording');

        await advance(3000);
        await untilStopped();
        const state = recordingSessionService.getState();
        expect(state.status).toBe('stopped');
        expect(state.autoStopReason).toBe('hard_duration_cap');
        expect(storageState.savedLectures[0]?.status).toBe('completed');
        expect(toastShown.find((t) => t.message === '已自動結束錄音並儲存')?.detail).toContain('1 小時');
    });
});

describe('字幕落後提示', () => {
    it('落後不到 10 秒不提示；超過才提示，追上後消失', async () => {
        await recordingSessionService.start('c', 'l');

        backlog.sec = 6;
        await advance(500);
        expect(recordingSessionService.getState().asrLagSec).toBeUndefined();

        backlog.sec = 23.4;
        await advance(500);
        expect(recordingSessionService.getState().asrLagSec).toBe(25);

        backlog.sec = 2;
        await advance(500);
        expect(recordingSessionService.getState().asrLagSec).toBeUndefined();
    });

    it('暫停時收起提示', async () => {
        await recordingSessionService.start('c', 'l');
        backlog.sec = 40;
        await advance(500);
        expect(recordingSessionService.getState().asrLagSec).toBe(40);

        await recordingSessionService.pause();
        expect(recordingSessionService.getState().asrLagSec).toBeUndefined();
    });
});

describe('結束時字幕還有積壓', () => {
    it('積壓還在消化就繼續等，不會因為固定秒數到了就丟掉尾段字幕', async () => {
        await recordingSessionService.start('c', 'l');

        // 結束時還有 5 分鐘的聲音沒轉成字幕；引擎每秒消化 2 秒的聲音（共需 150 秒）。
        backlog.sec = 300;
        let finishAsr!: () => void;
        const { transcriptionService } = await import('../transcriptionService');
        vi.mocked(transcriptionService.stop).mockImplementationOnce(
            () => new Promise<void>((resolve) => { finishAsr = resolve; }),
        );
        const drain = setInterval(() => {
            backlog.sec = Math.max(0, backlog.sec - 1);
            if (backlog.sec === 0) finishAsr();
        }, 500);

        const stopping = recordingSessionService.stop();
        // 這裡要讓等待迴圈的每一輪都真的跑到，所以用逐步推進。
        await vi.advanceTimersByTimeAsync(60_000);
        // 一分鐘後仍在等辨識收尾（舊做法 10 秒就放棄了），並告訴畫面還剩多少。
        expect(recordingSessionService.getState().status).toBe('stopping');
        expect(recordingSessionService.getState().stopPhase).toBe('transcribe');
        expect(recordingSessionService.getState().asrLagSec).toBeGreaterThan(100);
        expect(mockRecorderInstance.finalizeToDisk).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(95_000);
        clearInterval(drain);
        await untilStopped();
        await stopping;
        expect(recordingSessionService.getState().stopPhase).toBe('done');
        expect(recordingSessionService.getState().asrLagSec).toBeUndefined();
        expect(mockRecorderInstance.finalizeToDisk).toHaveBeenCalledTimes(1);
    });

    it('引擎卡死（積壓完全不動）30 秒才放棄等待；錄音照樣存，並說明最後多久沒有字幕', async () => {
        await recordingSessionService.start('c', 'l');
        backlog.sec = 300;
        const { transcriptionService } = await import('../transcriptionService');
        vi.mocked(transcriptionService.stop).mockImplementationOnce(
            () => new Promise<void>(() => undefined),
        );

        const stopping = recordingSessionService.stop();
        await vi.advanceTimersByTimeAsync(29_000);
        expect(recordingSessionService.getState().stopPhase).toBe('transcribe');
        await vi.advanceTimersByTimeAsync(1_500);
        await untilStopped();
        await stopping;
        expect(recordingSessionService.getState().stopPhase).toBe('done');
        expect(storageState.savedLectures[0]?.status).toBe('completed');
        const notice = toastShown.find((t) => t.message === '錄音已完整儲存，最後一段還沒有字幕');
        expect(notice?.detail).toContain('5 分 0 秒');
        expect(notice?.durationMs).toBe(0);
    });
});

describe('關閉 App 時字幕還沒轉完', () => {
    it('引擎卡死放棄等待：不回報「完整存好」，並留下說明（視窗不會悄悄關掉）', async () => {
        await recordingSessionService.start('c', 'l');
        backlog.sec = 120;
        const { transcriptionService } = await import('../transcriptionService');
        vi.mocked(transcriptionService.stop).mockImplementationOnce(
            () => new Promise<void>(() => undefined),
        );

        const closing = recordingSessionService.mustFinalizeSync();
        await vi.advanceTimersByTimeAsync(31_000);
        await untilStopped();

        expect(await closing).toBe(false);
        // 錄音本身有存好。
        expect(storageState.savedLectures[0]?.status).toBe('completed');
        const notice = toastShown.find((t) => t.message === '錄音已完整儲存，最後一段還沒有字幕');
        expect(notice?.detail).toContain('2 分 0 秒');
    });

    it('字幕都轉完：照常回報存好，可以關', async () => {
        await recordingSessionService.start('c', 'l');
        const closing = recordingSessionService.mustFinalizeSync();
        await untilStopped();
        expect(await closing).toBe(true);
        expect(toastShown).toHaveLength(0);
    });
});

describe('第六輪審查：辨識收尾卡住但積壓是 0', () => {
    it('最後那一步沒完成就不算成功：不能關 App、明講字幕可能不完整、回放頁會提示可補', async () => {
        await recordingSessionService.start('c', 'l');
        backlog.sec = 0; // 聲音都送進引擎了，卡的是「收掉辨識段、吐出最後幾句」那一步
        const { transcriptionService } = await import('../transcriptionService');
        vi.mocked(transcriptionService.stop).mockImplementationOnce(
            () => new Promise<void>(() => undefined),
        );

        const closing = recordingSessionService.mustFinalizeSync();
        await vi.advanceTimersByTimeAsync(31_000);
        await untilStopped();

        expect(await closing).toBe(false);
        expect(storageState.savedLectures[0]?.status).toBe('completed'); // 錄音有存好
        const notice = toastShown.find((t) => t.message === '錄音已完整儲存，最後一段還沒有字幕');
        expect(notice?.detail).toContain('最後幾句可能沒有轉成字幕');
        expect(notice?.detail).toContain('補上字幕');
        expect(notice?.durationMs).toBe(0);
        expect(isTranscriptMarkedIncomplete('l')).toBe(true);
    });

    it('收尾那一步自己報錯也一樣不算成功', async () => {
        await recordingSessionService.start('c', 'l');
        const { transcriptionService } = await import('../transcriptionService');
        vi.mocked(transcriptionService.stop).mockRejectedValueOnce(new Error('engine gone'));

        const closing = recordingSessionService.mustFinalizeSync();
        await untilStopped();

        expect(await closing).toBe(false);
        expect(isTranscriptMarkedIncomplete('l')).toBe(true);
    });

    it('正常收尾：不留標記', async () => {
        await recordingSessionService.start('c', 'l');
        const stopping = recordingSessionService.stop();
        await untilStopped();
        await stopping;
        expect(isTranscriptMarkedIncomplete('l')).toBe(false);
    });
});

describe('結束時翻譯還沒做完', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('還有句子陸續翻好就繼續等（舊做法 10 秒就放掉），畫面知道還剩幾句', async () => {
        await recordingSessionService.start('c', 'l');
        // 結束時還有 40 句等翻譯，每 2 秒翻好一句（共 80 秒）。
        let left = 40;
        let finish!: () => void;
        vi.spyOn(translationPipeline, 'getPendingCount').mockImplementation(() => left);
        vi.spyOn(translationPipeline, 'awaitDrain').mockImplementation(
            () => new Promise<void>((resolve) => { finish = resolve; }),
        );
        const work = setInterval(() => {
            left = Math.max(0, left - 1);
            if (left === 0) finish();
        }, 2000);

        const stopping = recordingSessionService.stop();
        await vi.advanceTimersByTimeAsync(30_000);
        expect(recordingSessionService.getState().stopPhase).toBe('transcribe');
        expect(recordingSessionService.getState().translationBacklog).toBeGreaterThan(20);
        expect(mockRecorderInstance.finalizeToDisk).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(52_000);
        clearInterval(work);
        await untilStopped();
        await stopping;
        expect(recordingSessionService.getState().stopPhase).toBe('done');
        expect(recordingSessionService.getState().translationBacklog).toBeUndefined();
        // 全部翻完：不該有「還沒有中文翻譯」的通知。
        expect(toastShown.filter((t) => t.message.includes('還沒有中文翻譯'))).toHaveLength(0);
    });

    it('翻譯完全不動 30 秒才放棄：錄音與字幕照存，明講少了幾句的中文、去哪裡補', async () => {
        await recordingSessionService.start('c', 'l');
        vi.spyOn(translationPipeline, 'getPendingCount').mockReturnValue(7);
        vi.spyOn(translationPipeline, 'awaitDrain').mockImplementation(() => new Promise<void>(() => undefined));

        const stopping = recordingSessionService.stop();
        await vi.advanceTimersByTimeAsync(29_000);
        expect(recordingSessionService.getState().stopPhase).toBe('transcribe');
        await vi.advanceTimersByTimeAsync(1_500);
        await untilStopped();
        await stopping;

        expect(recordingSessionService.getState().stopPhase).toBe('done');
        expect(storageState.savedLectures[0]?.status).toBe('completed');
        const notice = toastShown.find((t) => t.message === '錄音與字幕已儲存，最後 7 句還沒有中文翻譯');
        expect(notice?.detail).toContain('補上譯文');
        expect(notice?.durationMs).toBe(0);
    });

    it('關閉 App 時翻譯沒做完：不當成功悄悄關掉', async () => {
        await recordingSessionService.start('c', 'l');
        vi.spyOn(translationPipeline, 'getPendingCount').mockReturnValue(3);
        vi.spyOn(translationPipeline, 'awaitDrain').mockImplementation(() => new Promise<void>(() => undefined));

        const closing = recordingSessionService.mustFinalizeSync();
        await vi.advanceTimersByTimeAsync(31_000);
        await untilStopped();

        expect(await closing).toBe(false);
        expect(toastShown.some((t) => t.message === '錄音與字幕已儲存，最後 3 句還沒有中文翻譯')).toBe(true);
    });
});

describe('辨識引擎一次只給一件事用', () => {
    it('正在從錄音重新產生字幕時不能開始錄音；結束後就可以', async () => {
        expect(acquireAsr('retranscribe', 'other-lecture')).toBe(true);
        await expect(recordingSessionService.start('c', 'l')).rejects.toThrow('正在從錄音重新產生字幕');
        expect(recordingSessionService.getState().status).toBe('idle');
        expect(mockRecorderInstance.start).not.toHaveBeenCalled();
        expect(asrOwner()).toBe('retranscribe'); // 沒有搶走別人的鎖

        releaseAsr('retranscribe');
        await recordingSessionService.start('c', 'l');
        expect(recordingSessionService.getState().status).toBe('recording');
        expect(asrOwner()).toBe('recording');
    });

    it('上一個引擎呼叫逾時還沒回來：開始錄音時明講要重開 App，不是按了沒反應', async () => {
        let comeBack!: () => void;
        markAsrEngineStuck(new Promise<void>((resolve) => { comeBack = resolve; }));

        await expect(recordingSessionService.start('c', 'l')).rejects.toThrow(
            '字幕引擎沒有回應，請重新開啟 App 後再錄音。',
        );
        expect(recordingSessionService.getState().status).toBe('idle');
        expect(mockRecorderInstance.start).not.toHaveBeenCalled();
        expect(asrOwner()).toBeNull(); // 沒有拿了鎖卻不放

        // 那個呼叫回來了：恢復正常。
        comeBack();
        await advance(0);
        expect(isAsrEngineStuck()).toBe(false);
        await recordingSessionService.start('c', 'l');
        expect(recordingSessionService.getState().status).toBe('recording');
    });

    it('錄音存好之後放掉引擎', async () => {
        await recordingSessionService.start('c', 'l');
        const stopping = recordingSessionService.stop();
        await untilStopped();
        await stopping;
        expect(asrOwner()).toBeNull();
    });
});

describe('聲音沒錄到的提示', () => {
    it('錄到的聲音跟得上計時就不提示；少了 15 秒以上才提示', async () => {
        await recordingSessionService.start('c', 'l');

        // 還沒收到第一塊聲音：不判斷。
        await advance(20_000);
        expect(recordingSessionService.getState().audioGapSec).toBeUndefined();

        // 正常：錄到的長度和計時只差不到一秒。
        capture.sec = 59.5;
        await advance(40_000);
        expect(recordingSessionService.getState().audioGapSec).toBeUndefined();

        // 電腦太忙：又過了 60 秒，只多錄到 22 秒。
        capture.sec = 81.5;
        await advance(60_000);
        expect(recordingSessionService.getState().audioGapSec).toBe(40);
    });

    it('暫停的時間不算沒錄到', async () => {
        await recordingSessionService.start('c', 'l');
        capture.sec = 30;
        await advance(30_000);
        await recordingSessionService.pause();
        await advance(10 * MIN);
        await recordingSessionService.resume();
        capture.sec = 60;
        await advance(30_000);
        expect(recordingSessionService.getState().audioGapSec).toBeUndefined();
    });
});

describe('暫停再續錄', () => {
    it('暫停兩次（其中一次很久）：計時只算實際錄音的時間，暫停不觸發安全閥', async () => {
        storageState.settings = { recording: { maxDurationHours: 1 } };
        await recordingSessionService.start('c', 'l');

        await lectureFor(20 * MIN);
        await recordingSessionService.pause();
        await advance(30_000); // 短暫停
        await recordingSessionService.resume();

        await lectureFor(20 * MIN);
        await recordingSessionService.pause();
        await advance(3 * HOUR); // 暫停很久：超過上限也超過靜音門檻
        expect(recordingSessionService.getState().status).toBe('paused');
        expect(recordingSessionService.getState().safetyPrompt).toBeUndefined();
        await recordingSessionService.resume();

        await advance(1000);
        // 畫面上的計時：40 分鐘出頭，不是 3 小時 40 分。
        const elapsed = recordingSessionService.getState().elapsed;
        expect(elapsed).toBeGreaterThanOrEqual(40 * 60);
        expect(elapsed).toBeLessThan(40 * 60 + 5);

        // 再錄 19 分鐘（共 59 分多）還在錄；滿 1 小時才自動結束。
        speak();
        await lectureFor(19 * MIN);
        expect(recordingSessionService.getState().status).toBe('recording');

        await advance(MIN + 2000);
        await untilStopped();
        expect(recordingSessionService.getState().autoStopReason).toBe('hard_duration_cap');
    });

    it('暫停中不會跳靜音詢問；續錄後重新算 30 分鐘', async () => {
        await recordingSessionService.start('c', 'l');
        await advance(29 * MIN);
        await recordingSessionService.pause();
        await advance(HOUR);
        expect(recordingSessionService.getState().safetyPrompt).toBeUndefined();

        await recordingSessionService.resume();
        await advance(29 * MIN);
        expect(recordingSessionService.getState().safetyPrompt).toBeUndefined();

        await advance(MIN);
        expect(recordingSessionService.getState().safetyPrompt).toBeDefined();
    });
});
