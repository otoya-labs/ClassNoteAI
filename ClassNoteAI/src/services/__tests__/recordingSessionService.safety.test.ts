/**
 * recordingSessionService × 安全閥：忘記按停止時自動結束並儲存。
 *
 * 判斷邏輯本身在 recordingSessionSafetyService.test.ts；這裡測接線：
 * 自動結束真的走完儲存流程、時數上限讀設定、暫停的時間不計入。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { recordingSessionService } from '../recordingSessionService';
import { subtitleStream } from '../streaming/subtitleStream';

const mockRecorderInstance = {
    onChunk: vi.fn(),
    enablePersistence: vi.fn(),
    start: vi.fn(async () => undefined),
    pause: vi.fn(),
    resume: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    getInputDeviceInfo: vi.fn(() => null),
    getRecordingInfo: vi.fn(() => ({ duration: 1860, sampleRate: 48_000, chunks: 1 })),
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

/** 有人一直在講課：每 10 分鐘出一次字幕，總共推進 ms。 */
async function lectureFor(ms: number): Promise<void> {
    for (let done = 0; done < ms; done += 10 * MIN) {
        await vi.advanceTimersByTimeAsync(Math.min(10 * MIN, ms - done));
        speak();
    }
}

/** 儲存流程裡有真的動態載入，除了推進假時鐘，還要讓出真實的事件迴圈。 */
async function untilStopped(): Promise<void> {
    for (let i = 0; i < 400; i += 1) {
        if (recordingSessionService.getState().status === 'stopped') return;
        await vi.advanceTimersByTimeAsync(50);
        await new Promise<void>((resolve) => setImmediate(resolve));
    }
}

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    vi.setSystemTime(new Date('2026-01-01T09:00:00Z'));
    storageState.settings = {};
    storageState.savedLectures = [];
    toastShown.length = 0;
    mockRecorderInstance.finalizeToDisk.mockClear();
    recordingSessionService.reset();
});

afterEach(() => {
    recordingSessionService.reset();
    vi.useRealTimers();
});

describe('靜音太久', () => {
    it('30 分鐘沒人聲先詢問；60 秒沒回應就自動結束並把錄音存好', async () => {
        await recordingSessionService.start('c', 'l');

        await vi.advanceTimersByTimeAsync(30 * MIN - 1000);
        expect(recordingSessionService.getState().safetyPrompt).toBeUndefined();

        await vi.advanceTimersByTimeAsync(1000);
        const prompt = recordingSessionService.getState().safetyPrompt;
        expect(prompt?.kind).toBe('long_silence');
        expect(prompt?.deadlineMs).toBe(Date.now() + 60_000);
        expect(recordingSessionService.getState().status).toBe('recording');

        await vi.advanceTimersByTimeAsync(61_000);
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
        await vi.advanceTimersByTimeAsync(30 * MIN);
        expect(recordingSessionService.getState().safetyPrompt).toBeDefined();

        recordingSessionService.keepRecordingAfterSilencePrompt();
        expect(recordingSessionService.getState().safetyPrompt).toBeUndefined();

        await vi.advanceTimersByTimeAsync(29 * MIN);
        expect(recordingSessionService.getState().status).toBe('recording');
        expect(recordingSessionService.getState().safetyPrompt).toBeUndefined();

        await vi.advanceTimersByTimeAsync(MIN);
        expect(recordingSessionService.getState().safetyPrompt).toBeDefined();
    });

    it('詢問開著時使用者自己按結束：正常儲存，不算自動結束', async () => {
        await recordingSessionService.start('c', 'l');
        await vi.advanceTimersByTimeAsync(30 * MIN);
        expect(recordingSessionService.getState().safetyPrompt).toBeDefined();

        const stopping = recordingSessionService.stop();
        await untilStopped();
        await stopping;

        const state = recordingSessionService.getState();
        expect(state.status).toBe('stopped');
        expect(state.autoStopReason).toBeUndefined();
        expect(state.safetyPrompt).toBeUndefined();

        // 計時器已停：倒數時間過了也不會再觸發第二次結束。
        await vi.advanceTimersByTimeAsync(5 * MIN);
        expect(storageState.savedLectures).toHaveLength(1);
    });
});

describe('時數上限', { timeout: 60_000 }, () => {
    it('預設 4 小時：先提醒，到上限自動結束並儲存', async () => {
        await recordingSessionService.start('c', 'l');

        await lectureFor(4 * HOUR - 10 * MIN - 1000);
        expect(toastShown).toHaveLength(0);

        await vi.advanceTimersByTimeAsync(1000);
        await vi.advanceTimersByTimeAsync(0);
        expect(toastShown.map((t) => t.message)).toContain('再 10 分鐘會自動結束錄音');
        expect(recordingSessionService.getState().status).toBe('recording');

        speak();
        await vi.advanceTimersByTimeAsync(10 * MIN + 2000);
        await untilStopped();
        const state = recordingSessionService.getState();
        expect(state.status).toBe('stopped');
        expect(state.autoStopReason).toBe('hard_duration_cap');
        expect(storageState.savedLectures[0]?.status).toBe('completed');
        expect(toastShown.find((t) => t.message === '已自動結束錄音並儲存')?.detail).toContain('4 小時');
    });

    it('使用者在設定改成 1 小時就照 1 小時', async () => {
        storageState.settings = { recording: { maxDurationHours: 1 } };
        await recordingSessionService.start('c', 'l');

        await lectureFor(HOUR - 1000);
        expect(recordingSessionService.getState().status).toBe('recording');

        await vi.advanceTimersByTimeAsync(3000);
        await untilStopped();
        expect(recordingSessionService.getState().status).toBe('stopped');
        expect(recordingSessionService.getState().autoStopReason).toBe('hard_duration_cap');
    });

    it('讀不到設定時仍用預設 4 小時，不會讓錄音無上限', async () => {
        storageState.settings = null;
        await recordingSessionService.start('c', 'l');

        await lectureFor(3 * HOUR + 50 * MIN);
        expect(recordingSessionService.getState().status).toBe('recording');

        await lectureFor(10 * MIN + 2000);
        await untilStopped();
        expect(recordingSessionService.getState().autoStopReason).toBe('hard_duration_cap');
    });
});

describe('暫停再續錄', { timeout: 60_000 }, () => {
    it('暫停兩次（其中一次很久）：計時只算實際錄音的時間，暫停不觸發安全閥', async () => {
        storageState.settings = { recording: { maxDurationHours: 1 } };
        await recordingSessionService.start('c', 'l');

        await lectureFor(20 * MIN);
        await recordingSessionService.pause();
        await vi.advanceTimersByTimeAsync(30_000); // 短暫停
        await recordingSessionService.resume();

        await lectureFor(20 * MIN);
        await recordingSessionService.pause();
        await vi.advanceTimersByTimeAsync(3 * HOUR); // 暫停很久：超過上限也超過靜音門檻
        expect(recordingSessionService.getState().status).toBe('paused');
        expect(recordingSessionService.getState().safetyPrompt).toBeUndefined();
        await recordingSessionService.resume();

        await vi.advanceTimersByTimeAsync(1000);
        // 畫面上的計時：40 分鐘出頭，不是 3 小時 40 分。
        const elapsed = recordingSessionService.getState().elapsed;
        expect(elapsed).toBeGreaterThanOrEqual(40 * 60);
        expect(elapsed).toBeLessThan(40 * 60 + 5);

        // 再錄 19 分鐘（共 59 分多）還在錄；滿 1 小時才自動結束。
        speak();
        await lectureFor(19 * MIN);
        expect(recordingSessionService.getState().status).toBe('recording');

        await vi.advanceTimersByTimeAsync(MIN + 2000);
        await untilStopped();
        expect(recordingSessionService.getState().autoStopReason).toBe('hard_duration_cap');
    });

    it('暫停中不會跳靜音詢問；續錄後重新算 30 分鐘', async () => {
        await recordingSessionService.start('c', 'l');
        await vi.advanceTimersByTimeAsync(29 * MIN);
        await recordingSessionService.pause();
        await vi.advanceTimersByTimeAsync(HOUR);
        expect(recordingSessionService.getState().safetyPrompt).toBeUndefined();

        await recordingSessionService.resume();
        await vi.advanceTimersByTimeAsync(29 * MIN);
        expect(recordingSessionService.getState().safetyPrompt).toBeUndefined();

        await vi.advanceTimersByTimeAsync(MIN);
        expect(recordingSessionService.getState().safetyPrompt).toBeDefined();
    });
});
