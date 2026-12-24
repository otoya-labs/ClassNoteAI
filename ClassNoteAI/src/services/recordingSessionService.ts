/**
 * recordingSessionService — Phase 7 Sprint 1 singleton.
 *
 * Owns the full recording lifecycle (mic → ASR → segment buffer →
 * stop pipeline) so it survives navigation between H18 pages. UI
 * components subscribe to {@link RecordingSessionState} and dispatch
 * commands through this service; they MUST NOT poke at the underlying
 * `AudioRecorder` / `transcriptionService` directly.
 *
 * Both Stop and Save & Close persist the WAV, subtitles and lecture row.
 * Only an explicit Stop launches background summarization and indexing.
 *
 * Why a singleton (not a hook):
 *   - useRecordingSession used to own the AudioRecorder instance via a
 *     useRef. Switching from the recording page to "Home" unmounted the
 *     hook and tore the recorder down mid-recording. Pulling state up
 *     to a module-level singleton lets the user navigate freely.
 *
 * Lazy imports for toastService / storageService / recordingDeviceMonitor
 * keep this module from pulling in the toast UI tree (and
 * isomorphic-dompurify) at boot when only the type/contract is needed.
 */

import { invoke } from '@tauri-apps/api/core';
import type { PersistedTranscriptSegment } from './recordingRecoveryService';
import type { SubtitleState, SubtitleSegment } from '../types/subtitle';
import type { Section, QARecord, ActionItem, Subtitle } from '../types';
import type { ShowToastOptions } from './toastService';

import {
    type RecordingSessionService,
    type RecordingSessionState,
    type RecordingStatus,
    type RecordingSegment,
    type StopPhase,
    type StartRecordingOptions,
    RECORDING_CHANGE_EVENT,
    type RecordingChangeDetail,
} from './__contracts__/recordingSessionService.contract';

import { AudioRecorder, type PersistenceStatus } from './audioRecorder';
import {
    checkRecordingStorage,
    formatSpan,
    storageAdvice,
    storageProblemOf,
    type StorageProblem,
} from './recordingStorage';
import { authService } from './authService';
import { transcriptionService } from './transcriptionService';
import { subtitleService } from './subtitleService';
import { taskTrackerService } from './taskTrackerService';
import { translationPipeline } from './streaming/translationPipeline';
import { summarizeStream } from './llm/tasks';
import { resolveActiveProvider } from './llm/registry';
import { buildDeviceChangeWarning, type RecordingInputSnapshot } from './recordingDeviceMonitor';
import { toRelativeSeconds } from '../utils/subtitleTimestamp';
import {
    ASR_ENGINE_STUCK_MESSAGE,
    acquireAsr,
    asrOwner,
    isAsrEngineStuck,
    releaseAsr,
} from './asrExclusive';
import { markSavedElsewhere } from './savedCopyFlag';
import { markTranscriptIncomplete } from './transcriptRepairFlag';
import {
    recordingSessionSafetyService,
    resolveMaxRecordingHours,
    type RecordingSafetyStopReason,
} from './recordingSessionSafetyService';

// NOTE: `storageService` stays behind the existing dynamic-import
// `storage()` helper. Static-importing it here makes it visible to the
// downstream test boundary (H18DeepApp.test.tsx mocks it via a factory
// referencing test-scope `mockStorage`) BEFORE the test's top-level
// consts have finished evaluating, which trips a Cannot-access-before-
// init ReferenceError. Lazy import preserves that test's contract.
//
// `taskTrackerService`, `summarizeStream`, `globalSearchService`, and
// `translationPipeline` are NOT subject to that constraint — no test
// downstream uses the same factory-with-closure-var pattern for them.
// Static-importing them avoids a different bug we hit in S2.3: vitest's
// dynamic-import mock cache occasionally returned the *real* module
// instead of the mocked one when the same `await import()` was issued
// concurrently from multiple call sites in stop() (steps 4/5 race).

// Re-export contract symbols so callers don't have to know we live
// behind a contract dir. Same pattern subtitleService et al. follow.
export type {
    RecordingSessionService,
    RecordingSessionState,
    RecordingStatus,
    RecordingSegment,
    StopPhase,
    StartRecordingOptions,
    RecordingChangeDetail,
};
export { RECORDING_CHANGE_EVENT };

/** Default state used at boot and after `reset()`. */
const INITIAL_STATE: RecordingSessionState = Object.freeze({
    status: 'idle',
    lectureId: undefined,
    courseId: undefined,
    segments: [],
    currentText: '',
    elapsed: 0,
    stopPhase: undefined,
    sessionStartMs: undefined,
    error: undefined,
    safetyPrompt: undefined,
    autoStopReason: undefined,
    asrLagSec: undefined,
    audioGapSec: undefined,
    storageAlert: undefined,
    unsaved: undefined,
    audioOutcome: undefined,
});

/** Hidden-then-visible threshold for the "system probably slept" toast.
 *  Below this we assume the user just clicked away briefly (alt-tab) and
 *  don't bother them. */
const VISIBILITY_SLEEP_THRESHOLD_MS = 30_000;

/** 字幕落後超過這個秒數才告訴使用者（問題 62：落後 > 10 秒才顯示）。 */
const ASR_LAG_NOTICE_SEC = 10;

/** 錄到的聲音比計時少超過這個秒數才告訴使用者。 */
const AUDIO_GAP_NOTICE_SEC = 15;

/** Elapsed-counter tick. 250 ms keeps the UI under 4 ticks/sec which is
 *  smooth for the running clock without blowing CPU. */
const ELAPSED_TICK_MS = 250;

/**
 * #177 regression guard: final ASR / translation drain must never keep the
 * stop pipeline pending forever. Native sidecars and local LLM translators can
 * hang; stop() should preserve already-committed data and continue to segment /
 * save instead of trapping the user on "processing final transcription".
 */
const STOP_FINALIZE_STEP_TIMEOUT_MS = 10_000;
/** 收尾辨識連續這麼久完全沒進展，才判定引擎卡死。電腦很忙時單一塊也可能要好幾秒。 */
const STOP_DRAIN_STALL_MS = 30_000;
/** 收尾辨識的總上限：再慢也不讓使用者等超過這麼久，錄音照樣存。 */
const STOP_DRAIN_MAX_MS = 20 * 60_000;
// A long recording may need considerably longer to wrap the PCM as WAV.
// A stalled IPC must still leave the user with a warning and an exit path.
const SAVE_TIMEOUT_MS = 120_000;

/** How long 「開始錄音」 waits for the transcription engine before giving up. */
export const START_ENGINE_TIMEOUT_MS = 30_000;

const COPY_FAILED: Record<StorageProblem, string> = {
    disk_full: '選的位置空間不夠。請換一個位置再試。',
    read_only: '選的位置不能寫入。請換一個位置再試。',
    missing: '錄音資料夾或選的位置找不到。請確認外接碟有接好，或換一個位置再試。',
    stalled: '硬碟一直沒有回應。請確認外接碟有接好再試。',
    other: '寫入時出錯。請換一個位置再試。',
};

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

async function withStartTimeout<T>(promise: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
        return await Promise.race([
            promise,
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => {
                    reject(new Error(
                        `轉錄引擎 ${START_ENGINE_TIMEOUT_MS / 1000} 秒內沒有回應，沒有開始錄音。` +
                            '請重新啟動 ClassNoteAI 再試；若仍然發生，到「個人頁 → 本地轉錄」確認模型已安裝。',
                    ));
                }, START_ENGINE_TIMEOUT_MS);
            }),
        ]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

async function withStopTimeout<T>(
    promise: Promise<T>,
    label: string,
    timeoutMs = STOP_FINALIZE_STEP_TIMEOUT_MS,
): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
        return await Promise.race([
            promise,
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => {
                    reject(new Error(`${label} timed out after ${timeoutMs}ms`));
                }, timeoutMs);
            }),
        ]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

// Normal stop and recovery must write identical IDs so retries update the
// same SQLite rows. The live pipeline appends sentences in commit order.
function transcriptFields(
    seg: SubtitleSegment,
    index: number,
    lectureId: string,
    sessionStart: number,
): PersistedTranscriptSegment {
    return {
        id: `sub-${lectureId}-${index}`,
        timestamp: toRelativeSeconds(seg.startTime, sessionStart),
        text_en: seg.roughText ?? seg.displayText ?? '',
        text_zh: seg.roughTranslation ?? seg.displayTranslation,
        type: seg.fineText ? 'fine' : 'rough',
        speaker_role: seg.speakerRole,
        speaker_id: seg.speakerId,
    };
}

/** 結束時沒存好的部分。已經存好的欄位設成 null／路徑，重試時跳過。 */
interface UnfinishedSave {
    lectureId: string;
    courseId: string;
    owner: string;
    /** 還沒進資料庫的字幕；null 代表已經存好。 */
    subtitles: Subtitle[] | null;
    subtitleCount: number;
    /** 已經存好的音檔；null 代表還沒存好。 */
    audioPath: string | null;
    audioProblem?: StorageProblem;
    /** 根本沒有聲音可存（硬碟和記憶體都沒有），重試時不用管音檔。 */
    noAudio?: boolean;
}

class RecordingSessionServiceImpl implements RecordingSessionService {
    private state: RecordingSessionState = { ...INITIAL_STATE, segments: [] };
    private subscribers = new Set<(s: RecordingSessionState) => void>();
    /** Idempotence guard — concurrent `start()` calls for the same lecture
     *  share this promise instead of double-starting the recorder. */
    private startInProgress: Promise<void> | null = null;
    private elapsedTimer: ReturnType<typeof setInterval> | null = null;
    private visibilityHidden = false;
    private visibilityHiddenAt: number | null = null;
    /** Last-known input device snapshot — used by recordingDeviceMonitor
     *  to detect mid-recording switches and warn the user. */
    private lastInputSnapshot: RecordingInputSnapshot | null = null;
    /** Subtitle stream subscription (so `state.segments` mirrors live ASR). */
    private subtitleUnsub: (() => void) | null = null;
    private readonly transcriptWrites = new Map<string, Promise<void>>();
    /** Ref to the active mic track so we can subscribe `onended` and inspect
     *  `readyState` from the visibilitychange handler. */
    private micTrack: MediaStreamTrack | null = null;
    /** Set to `true` once `attachVisibilityListener()` has been called.
     *  Listener removal is idempotent. */
    private visibilityAttached = false;

    private recorder: AudioRecorder | null = null;
    /** Bumped by reset(), so a start() still preparing knows it was overtaken. */
    private resetCount = 0;

    // cp75.22 — pause-aware elapsed accounting. The previous build
    // computed `elapsed = (Date.now() - sessionStartMs) / 1000` with no
    // adjustment for time spent paused, so resuming after a 5-minute
    // pause made the running clock skip forward 5 minutes the moment
    // the timer restarted. We now track the cumulative paused
    // milliseconds plus the timestamp of the current pause (if any),
    // and subtract the total in `startElapsedTimer`'s tick handler.
    //
    // Both fields are reset to their defaults inside `_doStart` so a
    // second session does not inherit pause-time accumulated by the
    // first.
    private pauseStartedAtMs: number | null = null;
    private totalPausedMs = 0;
    /** 結束時來不及轉成字幕的錄音秒數（引擎卡死或等太久才會大於 0）。 */
    private untranscribedSec = 0;
    /**
     * 結束時辨識的收尾有沒有真的做完。積壓算出來是 0 不代表做完：最後那一步
     * （收掉辨識段、吐出最後幾句）也可能卡住。成功與否看這個，不看積壓。
     */
    private transcriptIncomplete = false;
    /** 結束時放棄等待、還沒翻成中文的句數。 */
    private untranslatedCount = 0;
    private unfinished: UnfinishedSave | null = null;
    private unfinishedBusy = false;
    /** 這次結束時音檔沒存好的原因。 */
    private failedAudio: StorageProblem | null = null;
    /** 這次寫不進硬碟之前就已經遺失的秒數，用來算這一次又少了多少。 */
    private lostBeforeOutage = 0;
    /** 還開著、說的是當下狀況的通知；狀況一變就收掉。 */
    private storageToast: number | null = null;
    /** Lazy-imported handle to toastService. We avoid top-level import so
     *  test bundles that don't render toasts (most of them) skip pulling
     *  the React tree. */
    private async toast() {
        const m = await import('./toastService');
        return m.toastService;
    }

    /**
     * Lazy-imported handle to storageService. Cached per-instance after
     * first import so we don't pay the dynamic-import roundtrip on every
     * step of the stop pipeline. Caching also dodges a vitest quirk
     * we hit in S2.3 where repeated `await import()` of the same module
     * occasionally resolved to the *real* module instead of the mocked
     * one when the imports overlapped in time.
     */
    private storageCache: typeof import('./storageService').storageService | null = null;
    private async storage() {
        if (this.storageCache) return this.storageCache;
        const m = await import('./storageService');
        this.storageCache = m.storageService;
        return m.storageService;
    }

    // ─── Public API ─────────────────────────────────────────────────────

    async start(
        courseId: string,
        lectureId: string,
        opts?: StartRecordingOptions,
    ): Promise<void> {
        // Idempotence: if a start is in flight, share its promise.
        if (this.startInProgress) {
            // If the in-flight start is for a *different* lecture, that's
            // a programming error — the caller should have stopped first.
            if (
                this.state.lectureId &&
                this.state.lectureId !== lectureId
            ) {
                throw new Error(
                    `recordingSessionService: another start() is in flight ` +
                        `for lecture ${this.state.lectureId}; refuse to ` +
                        `start ${lectureId}`,
                );
            }
            return this.startInProgress;
        }

        if (this.state.status === 'stopping') {
            throw new Error('錄音仍在儲存中，請稍後再開始。');
        }

        // 錄音器只有一個，開始新的會清掉還留在記憶體裡的上一堂課。
        if (this.unfinished && !await this.retryUnfinished()) {
            throw new Error('上一堂課的錄音還沒存好，請先再試一次、另存，或選擇不存。');
        }

        // Already actively recording? Match-or-reject.
        if (
            this.state.status === 'recording' ||
            this.state.status === 'paused'
        ) {
            if (this.state.lectureId === lectureId) {
                // No-op — same session already live.
                return;
            }
            throw new Error(
                `recordingSessionService: a different recording is ` +
                    `already active (lecture=${this.state.lectureId}); ` +
                    `stop it before starting ${lectureId}`,
            );
        }

        // 上一次用引擎的呼叫逾時了還沒回來（例如補字幕的收尾卡住）：鎖已經放掉，
        // 但引擎還被那個呼叫占著，現在開始錄音只會卡在「準備錄音中」。明講原因。
        if (isAsrEngineStuck()) {
            throw new Error(ASR_ENGINE_STUCK_MESSAGE);
        }
        // 辨識引擎一次只能給一件事用。這把鎖是同步拿的，「重新產生字幕」
        // 進行中按開始錄音會在這裡被擋下，不會兩邊搶同一個引擎。
        if (!acquireAsr('recording', lectureId)) {
            throw new Error(
                asrOwner() === 'retranscribe'
                    ? '正在從錄音重新產生字幕，完成後才能開始錄音。'
                    : '錄音仍在進行中，請稍後再開始。',
            );
        }
        this.startInProgress = this._doStart(courseId, lectureId, opts);
        try {
            await this.startInProgress;
        } finally {
            this.startInProgress = null;
        }
    }

    /** Undo a start() that reset() overtook: close what it opened, touch no state. */
    private async discardAbandonedStart(recorder: AudioRecorder | null): Promise<void> {
        try {
            recorder?.disablePersistence?.();
            await recorder?.stop();
        } catch (err) {
            console.warn('[recordingSession] abandoned start: recorder cleanup failed', err);
        }
        // A newer session owns the engine by now if it holds the lock.
        if (asrOwner() === 'recording') return;
        try {
            await withStopTimeout(transcriptionService.stop(), 'transcription stop after abandoned start', 3_000);
        } catch (err) {
            console.warn('[recordingSession] abandoned start: engine stop failed', err);
        }
    }

    private async _doStart(
        courseId: string,
        lectureId: string,
        _opts?: StartRecordingOptions,
    ): Promise<void> {
        // Signing out while this is still preparing calls reset(), which
        // forgets the recorder. Keep our own handle so the microphone we
        // opened is still closed.
        const resetCount = this.resetCount;
        const abandoned = (): boolean => resetCount !== this.resetCount;
        let recorder: AudioRecorder | null = null;
        try {
            // cp75.22 — wipe the subtitleService singleton's segment
            // buffer BEFORE attaching the subscriber. The subscriber's
            // first fire mirrors `subtitleService.segments` into our
            // state.segments; if the previous session left segments in
            // the singleton (cleanupListeners only unsubscribes, it does
            // not clear), the new session would briefly flash the prior
            // session's content in the UI before the local reset wiped
            // it. Audit 3.1 + 3.2.
            try {
                subtitleService.clear();
            } catch (err) {
                console.warn(
                    '[recordingSession] subtitleService.clear failed:',
                    err,
                );
                // Non-fatal — degrades to "may flash old content for
                // one frame", which is the pre-cp75.22 behaviour.
            }

            // cp75.22 — reset pause-time accumulators so the new
            // session's elapsed counter does not subtract pause time
            // accumulated by the previous session.
            this.totalPausedMs = 0;
            this.pauseStartedAtMs = null;

            // Pre-flight: subscribe to subtitleService BEFORE asking the
            // recorder for a track so the very first ASR sentence isn't
            // dropped on the floor.
            this.attachSubtitleSubscriber();

            // Wire transcription. setLectureId for downstream consumers
            // that key off it (subtitle persistence will land in S2.3).
            try {
                transcriptionService.setLectureId(lectureId);
            } catch {
                /* fields may not exist in test stubs; tolerate */
            }
            // Bring up the recorder. Lazy-construct so test runs that
            // never call start() don't pay the AudioContext cost.
            //
            // cp75: pull the user-preferred mic from settings.audio.device_id
            // so the picker actually works. Before this, AudioRecorder({})
            // was hardcoded with no deviceId → getUserMedia always fell back
            // to the OS default mic, ignoring whatever the user picked in
            // PAudio. Tolerate failure — if device prep blows up we still
            // want to record (with the OS default).
            let preferredDeviceId: string | undefined;
            try {
                const { audioDeviceService } = await import('./audioDeviceService');
                const prepared = await audioDeviceService
                    .preparePreferredInputDeviceForRecording()
                    .catch(() => null);
                preferredDeviceId =
                    typeof prepared === 'string' && prepared.length > 0
                        ? prepared
                        : undefined;
            } catch (err) {
                console.warn(
                    '[recordingSession] device prep failed; using default mic',
                    err,
                );
            }
            // Signed out while preparing: the recorder that exists by now
            // belongs to the next session.
            if (abandoned()) return await this.discardAbandonedStart(null);
            if (!this.recorder) {
                this.recorder = new AudioRecorder(
                    preferredDeviceId ? { deviceId: preferredDeviceId } : {},
                );
            } else if (preferredDeviceId) {
                try {
                    this.recorder.setDeviceId(preferredDeviceId);
                } catch (err) {
                    console.warn('[recordingSession] setDeviceId failed', err);
                }
            }
            // Wire mic chunks → ASR. (useRecordingSession had this — the
            // reason 字幕 pane stayed blank in P6.5 before they wired it.)
            this.recorder.onChunk((chunk) => {
                transcriptionService.addAudioChunk(chunk);
            });

            // Try the folder before opening the microphone. A lecture that
            // cannot be stored must not look like it is being recorded.
            const existingSamples = await checkRecordingStorage(lectureId);
            if (abandoned()) return await this.discardAbandonedStart(null);
            this.recorder.onPersistenceChange?.(this.onPersistenceChange);
            this.lostBeforeOutage = 0;
            try {
                this.recorder.enablePersistence(lectureId, existingSamples);
            } catch {
                // Persistence is a recovery feature; not fatal if it
                // fails to wire up.
            }

            // Open the microphone now, while the window is still in front:
            // WebKit holds getUserMedia for a covered window, and loading the
            // engine below can take long enough for the user to switch away.
            recorder = this.recorder;
            await recorder.openStream();
            if (abandoned()) return await this.discardAbandonedStart(recorder);

            // The transcription engine is native; if it never answers (model
            // failed to load, runtime missing) the page used to sit on
            // 「準備錄音中…」 forever. Give up with an explanation instead.
            await withStartTimeout(transcriptionService.start());
            if (abandoned()) return await this.discardAbandonedStart(recorder);

            await recorder.start();
            if (abandoned()) return await this.discardAbandonedStart(recorder);

            // Track the mic snapshot for device-change detection.
            const info = this.recorder.getInputDeviceInfo();
            if (info) {
                this.lastInputSnapshot = {
                    label: info.label,
                    sampleRate: info.sampleRate,
                };
            }

            // W15: subscribe MediaStreamTrack.onended so we notice when
            // the OS yanks the mic mid-session (sleep, headset unplug,
            // permission revoked, etc.).
            this.attachMicTrackListener();

            // S1.14: spin up devicechange detection too. The helper
            // `buildDeviceChangeWarning` is pure — we drive it from
            // navigator.mediaDevices' devicechange event below.
            this.attachDeviceMonitor();

            // S1.6: visibilitychange — if hidden long enough that mic
            // probably went to sleep, warn on resume.
            this.attachVisibilityListener();

            // Flip state + start elapsed ticker.
            const now = Date.now();
            this.setState({
                status: 'recording',
                lectureId,
                courseId,
                segments: [],
                currentText: '',
                elapsed: 0,
                sessionStartMs: now,
                error: undefined,
                stopPhase: undefined,
                safetyPrompt: undefined,
                autoStopReason: undefined,
                asrLagSec: undefined,
                audioGapSec: undefined,
                storageAlert: undefined,
                unsaved: undefined,
                audioOutcome: undefined,
            });
            this.startElapsedTimer();
            await this.startSafetyValve();
            this.dispatch('start');
        } catch (err) {
            // A reset already tore the session down; don't write this error
            // into whatever came after it.
            if (abandoned()) return await this.discardAbandonedStart(recorder);
            // Best-effort cleanup so callers can retry.
            this.cleanupListeners();
            void this.releaseReserve();
            try {
                recorder?.disablePersistence?.();
                await recorder?.stop();
            } catch {
                /* swallow */
            }
            try {
                // Bounded: if the engine is the thing that hung, its stop()
                // may never answer either, and the error must still surface.
                await withStopTimeout(transcriptionService.stop(), 'transcription stop after failed start', 3_000);
            } catch {
                /* swallow */
            }
            this.setState({
                status: 'idle',
                error: err instanceof Error ? err.message : String(err),
            });
            throw err;
        }
    }

    async pause(): Promise<void> {
        if (this.state.status !== 'recording') return;
        try {
            this.recorder?.pause();
            transcriptionService.pause();
            // cp75.25 P1-B: also pause the translation pipeline so
            // queued (not yet dispatched) translations don't keep
            // arriving for ~10-15s after the user pressed pause.
            translationPipeline.pause();
        } catch (err) {
            console.warn('[recordingSessionService] pause failed:', err);
        }
        // cp75.22 — record the pause start so `resume()` can add the
        // pause window to `totalPausedMs`. Only set if we don't already
        // have a pending pause (defensive against duplicate pauses).
        if (this.pauseStartedAtMs === null) {
            this.pauseStartedAtMs = Date.now();
        }
        recordingSessionSafetyService.pause();
        this.stopElapsedTimer();
        this.setState({ status: 'paused', asrLagSec: undefined });
        this.dispatch('pause');
    }

    async resume(): Promise<void> {
        if (this.state.status !== 'paused') return;
        // cp75.25 P1-C: surface AudioContext.resume() errors. The
        // previous swallow (console.warn only) hid the case where
        // the OS suspended the AudioContext (laptop lid closed,
        // device sleep, etc.) — the user thought they were recording
        // but no audio was captured for the rest of the session.
        try {
            await this.recorder?.resume();
            transcriptionService.resume();
            // cp75.25 P1-B: lift the pause on the translation queue.
            translationPipeline.resume();
        } catch (err) {
            // Surface to caller via toast, revert to paused state so
            // the user can manually retry by stopping/starting again.
            console.warn(
                '[recordingSessionService] resume failed — surfacing toast:',
                err,
            );
            try {
                const toast = await this.toast();
                toast.error(
                    '錄音續錄失敗 — 麥克風 / 音訊裝置可能已斷開',
                    '請手動重啟錄音',
                );
            } catch (toastErr) {
                console.warn(
                    '[recordingSessionService] resume toast emit failed:',
                    toastErr,
                );
            }
            // Stay in 'paused' so callers can retry / stop. Don't
            // start the elapsed timer — we're not actually recording.
            this.setState({
                status: 'paused',
                error: err instanceof Error ? err.message : String(err),
            });
            throw err;
        }
        // cp75.22 — fold the just-finished pause window into the
        // running paused-total so the elapsed-tick handler subtracts
        // it from wall-clock. Without this, resuming caused the
        // running clock to skip forward by exactly the pause duration.
        if (this.pauseStartedAtMs !== null) {
            this.totalPausedMs += Date.now() - this.pauseStartedAtMs;
            this.pauseStartedAtMs = null;
        }
        recordingSessionSafetyService.resume();
        this.startElapsedTimer();
        this.setState({ status: 'recording' });
        this.dispatch('resume');
    }

    async stop(): Promise<void> {
        await this.finishRecording(false);
    }

    /** 靜音詢問上按「繼續錄音」：收起詢問，重新開始計算靜音時間。 */
    keepRecordingAfterSilencePrompt(): void {
        recordingSessionSafetyService.keepRecording();
    }

    // ─── 安全閥：忘記按停止時自動結束並儲存 ─────────────────────────────

    private async startSafetyValve(): Promise<void> {
        let maxHours = resolveMaxRecordingHours(undefined);
        try {
            const settings = await (await this.storage()).getAppSettings();
            maxHours = resolveMaxRecordingHours(settings?.recording?.maxDurationHours);
        } catch (err) {
            console.warn('[recordingSession] 讀不到錄音上限設定，使用預設值', err);
        }
        // 讀設定期間使用者可能已經按了結束。
        if (this.state.status !== 'recording' && this.state.status !== 'paused') return;
        recordingSessionSafetyService.start({
            config: { hardMaxMs: maxHours * 60 * 60 * 1000 },
            onLongSilenceWarning: (deadlineMs) => {
                this.setState({ safetyPrompt: { kind: 'long_silence', deadlineMs } });
            },
            onLongSilenceCleared: () => {
                if (this.state.safetyPrompt) this.setState({ safetyPrompt: undefined });
            },
            onHardCapSoon: (remainingMs) => {
                const minutes = Math.max(1, Math.round(remainingMs / 60_000));
                void this.toast().then((toast) =>
                    toast.show({
                        type: 'warning',
                        message: `再 ${minutes} 分鐘會自動結束錄音`,
                        detail: `單次錄音上限是 ${maxHours} 小時，到時會自動儲存。`,
                        durationMs: 30_000,
                        action: {
                            label: '調整上限',
                            navRequest: { kind: 'profile', tab: 'audio' },
                        },
                    }),
                ).catch(() => undefined);
            },
            onStop: (reason) => {
                void this.autoStop(reason, maxHours);
            },
        });
        if (this.state.status === 'paused') recordingSessionSafetyService.pause();
    }

    private async autoStop(reason: RecordingSafetyStopReason, maxHours: number): Promise<void> {
        if (this.state.status !== 'recording' && this.state.status !== 'paused') return;
        this.setState({ safetyPrompt: undefined, autoStopReason: reason });
        await this.finishRecording(false);
        const saved = this.state.stopPhase === 'done';
        try {
            const toast = await this.toast();
            toast.show({
                type: 'warning',
                message: saved ? '已自動結束錄音並儲存' : '已自動結束錄音',
                detail:
                    reason === 'long_silence'
                        ? '超過 30 分鐘沒有偵測到人聲，而且沒有回應是否繼續。'
                        : `已達單次錄音上限 ${maxHours} 小時。可在設定的「音訊與字幕」調整。`,
                // 使用者多半不在電腦前，留著等他回來看。
                durationMs: 0,
            });
        } catch (err) {
            console.warn('[recordingSession] auto-stop toast failed:', err);
        }
    }

    private async finishRecording(exiting: boolean): Promise<void> {
        if (
            this.state.status !== 'recording' &&
            this.state.status !== 'paused'
        ) {
            // Idle / stopping / stopped → no-op. Callers that need
            // idempotence can call without checking.
            return;
        }

        // cp75.35 (Audit 1) — fold any pending pause window into
        // totalPausedMs BEFORE stopping the elapsed timer. If the user
        // clicks 停止 while in `paused`, pauseStartedAtMs is non-null
        // and would never be folded otherwise (resume() is what normally
        // does the fold). Without this, anything that recomputes
        // elapsed from `(now - sessionStart - totalPausedMs) / 1000`
        // post-stop would include the pause window as live recording
        // time, and the saved lecture's elapsed-at-stop snapshot would
        // drift from wall-clock instead of recording-time semantics.
        if (this.pauseStartedAtMs !== null) {
            this.totalPausedMs += Date.now() - this.pauseStartedAtMs;
            this.pauseStartedAtMs = null;
        }

        recordingSessionSafetyService.stop();
        if (this.state.safetyPrompt) this.setState({ safetyPrompt: undefined });

        const lectureId = this.state.lectureId;
        const courseId = this.state.courseId;
        const owner = authService.getUserIdSegment();
        if (!lectureId || !courseId) {
            // Defensive — start() always sets both. If we somehow got
            // here without identifiers we cannot run the pipeline at all.
            this.stopElapsedTimer();
            this.cleanupListeners();
            this.setState({
                status: 'stopped',
                stopPhase: 'failed',
                error: 'no active lecture',
            });
            this.dispatch('stop');
            if (!exiting) await this.emitFinalStopToast(/* segmentSaved */ false);
            return;
        }

        // Stop the elapsed-timer regardless of which step we end up on.
        this.stopElapsedTimer();
        this.failedAudio = null;
        this.setState({
            status: 'stopping', stopPhase: 'transcribe', asrLagSec: undefined, storageAlert: undefined,
        });

        // Freeze the audio before draining ASR or wrapping PCM. Otherwise
        // the microphone can still enqueue audio while the final write runs.
        try {
            if (this.recorder) {
                await withStopTimeout(this.recorder.stop(), 'recorder.stop', SAVE_TIMEOUT_MS);
            }
        } catch (err) {
            console.warn('[recordingSession.stop] recorder.stop failed:', err);
        }

        // W17 · track step-by-step persistence outcomes so the final
        // coalesced toast at the bottom of stop() can describe what
        // actually got saved. We treat "subtitles persisted" as the
        // user-visible success bar — if step 3 succeeds the user can
        // still find their session even when step 2/6 had hiccups.
        let segmentSaved = false;

        // ──────────────────────────────────────────────────────────────
        // Step 1 · transcribe — flush ASR + drain pending translations
        // Failure here is NOT fatal; we lose the very last sentence's
        // zh translation in the worst case, but the user still has
        // everything that was already committed by step-2 onward.
        // ──────────────────────────────────────────────────────────────
        try {
            await this.drainTranscription();
        } catch (err) {
            console.error(
                '[recordingSession.stop] step 1 (transcribe) failed:',
                err,
            );
            // not fatal — keep going
        }
        try {
            // Stopping from pause must release the final queued sentence.
            // Keep receiving translation_ready until it has been processed.
            translationPipeline.resume();
            await this.drainTranslations();
        } catch (err) {
            console.error(
                '[recordingSession.stop] step 1 (translation drain) failed:',
                err,
            );
            // not fatal
        } finally {
            transcriptionService.detachSubtitleBridge();
        }

        // ──────────────────────────────────────────────────────────────
        // Step 2 · segment — wrap PCM → WAV on disk via the Rust side.
        // A failure here must not take the captions down with it: step 3
        // still runs, and the audio is kept for another attempt.
        // ──────────────────────────────────────────────────────────────
        this.setState({ stopPhase: 'segment' });
        let finalAudioPath: string | null = null;
        let audioFailure: unknown = null;
        try {
            finalAudioPath = await this.finalizeAudio(lectureId);
            if (!finalAudioPath) throw new Error('no WAV file was saved');
        } catch (err) {
            console.error(
                '[recordingSession.stop] step 2 (segment) failed:',
                err,
            );
            audioFailure = err;
        }
        // The captions may share a full disk with the audio.
        await this.releaseReserve();

        // ──────────────────────────────────────────────────────────────
        // Step 3 · index — saveSubtitles + invalidate global search
        // Subtitles are the user's other source-of-truth (search /
        // review). Failure here is fatal for the pipeline.
        // ──────────────────────────────────────────────────────────────
        this.setState({ stopPhase: 'index' });
        let subtitles: Subtitle[] = [];
        let subtitleFailure: unknown = null;
        try {
            const storage = await this.storage();
            const segments = subtitleService.getSegments();

            // The sidecar stores the original text and translation. Retain
            // the refined layers separately in SQLite on normal completion.
            const sessionStart = this.state.sessionStartMs ?? 0;
            subtitles = segments.map((seg, i) => {
                const startMs = Math.max(0, seg.startTime - sessionStart);
                return {
                    ...transcriptFields(seg, i, lectureId, sessionStart),
                    lecture_id: lectureId,
                    fine_text: seg.fineText,
                    fine_translation: seg.fineTranslation,
                    fine_confidence: seg.fineConfidence,
                    source: 'live' as const,
                    confidence: seg.roughConfidence,
                    created_at: new Date(
                        (this.state.sessionStartMs ?? Date.now()) + startMs,
                    ).toISOString(),
                };
            });

            await withStopTimeout(
                storage.saveSubtitles(subtitles), 'saveSubtitles', SAVE_TIMEOUT_MS,
            );
            segmentSaved = true;

            // N4 · keep global search index in sync. The service builds
            // its own index from storageService on next search; we just
            // need to invalidate so the *next* ⌘K query rebuilds with
            // the new lecture's data included. Dynamic import to keep
            // globalSearchService (which statically imports storageService)
            // out of the H18DeepApp.test.tsx mock-hoist hot path.
            try {
                const { globalSearchService } = await import('./globalSearchService');
                globalSearchService.invalidate();
            } catch (err) {
                console.warn(
                    '[recordingSession.stop] global search invalidate failed:',
                    err,
                );
                // not fatal — search will still rebuild from
                // classnote-courses-changed when the lecture row flips.
            }
        } catch (err) {
            console.error(
                '[recordingSession.stop] step 3 (index) failed:',
                err,
            );
            subtitleFailure = err;
        }

        if (audioFailure || subtitleFailure) {
            const failures: string[] = [];
            if (audioFailure) failures.push(`audio finalize failed: ${errorText(audioFailure)}`);
            if (subtitleFailure) failures.push(`subtitles save failed: ${errorText(subtitleFailure)}`);
            this.cleanupListeners();
            this.failedAudio = audioFailure ? storageProblemOf(audioFailure) : null;
            const audio = this.recorder?.getPersistenceStatus?.();
            const noAudio = !!audioFailure && !(audio && audio.diskSec + audio.unsavedSec > 0);
            // With the captions saved and no sound to rescue there is
            // nothing left to try.
            if (subtitleFailure || !noAudio) {
                this.keepUnfinished({
                    lectureId, courseId, owner,
                    subtitles: subtitleFailure ? subtitles : null,
                    subtitleCount: subtitles.length,
                    audioPath: finalAudioPath,
                    audioProblem: this.failedAudio ?? undefined,
                    noAudio,
                });
            }
            this.setState({
                status: 'stopped',
                stopPhase: 'failed',
                error: failures.join('; '),
            });
            this.dispatch('stop');
            if (!exiting) await this.emitFinalStopToast(segmentSaved);
            return;
        }

        // ──────────────────────────────────────────────────────────────
        // Save the lecture before running background tasks. The summary
        // reads the duration from SQLite to assign chapter timestamps.
        // ──────────────────────────────────────────────────────────────
        let lectureTitle = '';
        try {
            lectureTitle = await this.saveLectureRow(lectureId, courseId, finalAudioPath);
        } catch (err) {
            console.error(
                '[recordingSession.stop] step 6 (lecture status) failed:',
                err,
            );
            this.cleanupListeners();
            this.keepUnfinished({
                lectureId, courseId, owner,
                subtitles: null,
                subtitleCount: subtitles.length,
                audioPath: finalAudioPath,
            });
            this.setState({
                status: 'stopped',
                stopPhase: 'failed',
                error: err instanceof Error ? `lecture save failed: ${err.message}` : 'lecture save failed',
            });
            this.dispatch('stop');
            if (!exiting) await this.emitFinalStopToast(segmentSaved);
            return;
        }

        if (!exiting) {
            await this.launchBackgroundTasks(lectureId, lectureTitle, owner, true);
        }

        this.cleanupListeners();
        // Delete only after the WAV, subtitles and lecture were saved. Queue
        // behind every append, including translations arriving during stop.
        if (this.state.segments.length > 0) {
            const cleanup = this.queueTranscriptWrite(lectureId, () =>
                invoke<void>('discard_orphaned_transcript', { lectureId }),
            );
            try {
                await withStopTimeout(cleanup, 'transcript cleanup', 1500);
            } catch (err) {
                // A slow cleanup is harmless once the DB commit succeeded.
                console.warn('[recordingSession] transcript cleanup pending', err);
            }
        }
        this.setState({ status: 'stopped', stopPhase: 'done' });
        this.dispatch('stop');
        // 關閉 App 時平常不跳通知；但字幕沒轉完一定要講，不然視窗一關就沒人知道。
        if (this.transcriptIncomplete) markTranscriptIncomplete(lectureId);
        if (!exiting || this.transcriptIncomplete || this.untranslatedCount > 0) {
            await this.emitFinalStopToast(segmentSaved);
        }
    }

    /** Mark the lecture completed. Returns its title. */
    private async saveLectureRow(
        lectureId: string,
        courseId: string,
        audioPath: string | null,
    ): Promise<string> {
        // cp75.28 — also stamp the recorded duration. Pre cp75.28 this
        // was a hardcoded `0` (and in the existing-row branch, simply
        // omitted, so whatever stale value lived in `lecture.duration`
        // got carried forward — usually `0` from start()). That zero
        // cascaded into runBackgroundSummary → segmentSections /
        // extractSectionsFromSummary's heading-spread formula
        // `Math.round((i / N) * Math.max(0, durationSec))`, clamping
        // every section's timestamp to 0; downstream groupSubsBySections
        // then bucketed every subtitle into section 0, producing a
        // single "1 段到底" wall of text. Stamping the real duration
        // once here fixes both Issue 1 (章節 timestamp 全 00:00) and
        // Issue 2 (段落不分段).
        //
        // The recorder's `getRecordingInfo()` computes duration as
        // `totalSamples / sampleRate` — always non-zero after step 2's
        // `finalizeToDisk` returned successfully. We round to integer
        // seconds for storage (lecture.duration is `seconds`, integer).
        // Falls back to 0 only when the recorder is null, missing the
        // API (older test stubs), or throws.
        let recordedDurationSec = 0;
        try {
            const info = this.recorder?.getRecordingInfo?.();
            if (info && Number.isFinite(info.duration) && info.duration > 0) {
                recordedDurationSec = Math.round(info.duration);
            }
        } catch (err) {
            console.warn(
                '[recordingSession.stop] step 6 getRecordingInfo failed:',
                err,
            );
            // duration=0 is a degraded-but-functional result.
        }
        const storage = await this.storage();
        const lecture = await withStopTimeout(
            storage.getLecture(lectureId), 'getLecture', SAVE_TIMEOUT_MS,
        );
        if (lecture) {
            await withStopTimeout(storage.saveLecture({
                ...lecture,
                duration: recordedDurationSec,
                status: 'completed',
                audio_path: audioPath ?? lecture.audio_path,
                updated_at: new Date().toISOString(),
            }), 'saveLecture', SAVE_TIMEOUT_MS);
        } else {
            // No row yet — happens in tests that never created one.
            // Do a minimal upsert with the canonical shape. Cast
            // because Lecture type requires fields we don't have
            // here; the Rust side rejects truly invalid rows.
            await withStopTimeout(storage.saveLecture({
                id: lectureId,
                course_id: courseId,
                title: '',
                date: new Date().toISOString(),
                duration: recordedDurationSec,
                status: 'completed',
                audio_path: audioPath ?? undefined,
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
            } as unknown as Parameters<typeof storage.saveLecture>[0]), 'saveLecture', SAVE_TIMEOUT_MS);
        }
        return lecture?.title?.trim() ?? '';
    }

    private async finalizeAudio(lectureId: string): Promise<string | null> {
        if (!this.recorder) throw new Error('missing audio recorder');
        // Build the canonical audio path the same way the recovery
        // service does (recordingRecoveryService.recover) so the
        // app's audio-path conventions stay consistent.
        const audioDir = await withStopTimeout(
            invoke<string>('get_audio_dir'), 'get_audio_dir', SAVE_TIMEOUT_MS,
        );
        const sep =
            typeof navigator !== 'undefined' &&
            navigator.userAgent.includes('Windows')
                ? '\\'
                : '/';
        return await withStopTimeout(
            this.recorder.finalizeToDisk(
                `${audioDir}${sep}lecture_${lectureId}_${Date.now()}.wav`,
            ),
            'finalizeToDisk', SAVE_TIMEOUT_MS,
        );
    }

    private async releaseReserve(): Promise<void> {
        try {
            await withStopTimeout(invoke('release_recording_reserve'), 'release reserve', 2_000);
        } catch (err) {
            console.warn('[recordingSession] could not release the reserved space', err);
        }
    }

    // ─── 錄音寫不進硬碟 ────────────────────────────────────────────────

    private readonly onPersistenceChange = (status: PersistenceStatus): void => {
        if (this.state.status !== 'recording' && this.state.status !== 'paused') return;
        if (status.problem) {
            void this.clearStorageToast();
            this.setState({ storageAlert: {
                problem: status.problem,
                unsavedSec: status.unsavedSec,
                lostSec: status.lostSec,
            } });
            return;
        }
        this.setState({ storageAlert: undefined });
        const lost = status.lostSec - this.lostBeforeOutage;
        this.lostBeforeOutage = status.lostSec;
        // Captions committed meanwhile never reached the crash backup.
        const { lectureId, sessionStartMs } = this.state;
        if (lectureId) {
            subtitleService.getSegments().forEach((seg, i) => {
                const segment = transcriptFields(seg, i, lectureId, sessionStartMs ?? 0);
                void this.queueTranscriptWrite(lectureId, () =>
                    invoke<void>('append_transcript_segment', { lectureId, segment }),
                );
            });
        }
        void this.showStorageToast({
            type: lost > 0 ? 'warning' : 'success',
            message: '硬碟恢復了，錄音已經接著寫入',
            detail: lost > 0
                ? `有約 ${formatSpan(lost)}的聲音沒有存到，在錄音裡會是靜音。前後的聲音和字幕都在。`
                : '剛才的聲音也補寫進去了，沒有少。',
            durationMs: 0,
        });
    };

    private async clearStorageToast(): Promise<void> {
        const id = this.storageToast;
        this.storageToast = null;
        if (id !== null) (await this.toast()).dismiss(id);
    }

    private async showStorageToast(options: ShowToastOptions): Promise<void> {
        try {
            await this.clearStorageToast();
            this.storageToast = (await this.toast()).show(options);
        } catch (err) {
            console.warn('[recordingSession] storage toast failed:', err);
        }
    }

    /** 記住沒存好的部分，讓使用者可以再試、另存或放棄。 */
    private keepUnfinished(save: UnfinishedSave): void {
        this.unfinished = save;
        this.publishUnfinished();
    }

    private publishUnfinished(lastError?: string): void {
        const save = this.unfinished;
        if (!save) {
            this.setState({ unsaved: undefined });
            return;
        }
        const audio = this.recorder?.getPersistenceStatus?.();
        this.setState({ unsaved: {
            audioProblem: save.audioPath || save.noAudio ? undefined : save.audioProblem ?? 'other',
            diskSec: audio?.diskSec ?? 0,
            memorySec: audio?.unsavedSec ?? 0,
            subtitlesSaved: save.subtitles === null,
            subtitleCount: save.subtitleCount,
            busy: this.unfinishedBusy,
            lastError,
        } });
    }

    /** 一次只做一件。work 回傳給使用者看的失敗說明；沒有就是沒失敗。 */
    private async runOnUnfinished(
        work: (save: UnfinishedSave) => Promise<string | undefined>,
    ): Promise<void> {
        const save = this.unfinished;
        if (!save || this.unfinishedBusy) return;
        this.unfinishedBusy = true;
        this.publishUnfinished();
        let failure: string | undefined;
        try {
            failure = await work(save);
        } catch (err) {
            console.error('[recordingSession] unfinished save failed again:', err);
            failure = `還沒有全部存好。（${errorText(err)}）`;
        } finally {
            this.unfinishedBusy = false;
        }
        // reset() 可能在等待期間把整個 session 換掉。
        if (this.unfinished === save) this.publishUnfinished(failure);
    }

    /** 字幕沒進資料庫的話再存一次。回傳有沒有存好。 */
    private async saveUnfinishedSubtitles(save: UnfinishedSave): Promise<boolean> {
        if (!save.subtitles) return true;
        try {
            const storage = await this.storage();
            await withStopTimeout(storage.saveSubtitles(save.subtitles), 'saveSubtitles', SAVE_TIMEOUT_MS);
            save.subtitles = null;
            return true;
        } catch (err) {
            console.error('[recordingSession] captions still not saved:', err);
            return false;
        }
    }

    private async completeUnfinished(
        save: UnfinishedSave,
        audioOutcome?: RecordingSessionState['audioOutcome'],
    ): Promise<void> {
        const title = await this.saveLectureRow(save.lectureId, save.courseId, save.audioPath);
        this.unfinished = null;
        void this.clearStorageToast();
        if (this.transcriptIncomplete) markTranscriptIncomplete(save.lectureId);
        void this.queueTranscriptWrite(save.lectureId, () =>
            invoke<void>('discard_orphaned_transcript', { lectureId: save.lectureId }),
        );
        await this.launchBackgroundTasks(save.lectureId, title, save.owner, false);
        this.setState({ stopPhase: 'done', error: undefined, unsaved: undefined, audioOutcome });
        this.dispatch('stop');
    }

    /** 再試一次，只做還沒存好的部分。回傳是不是全部存好了。 */
    async retryUnfinished(): Promise<boolean> {
        const before = this.unfinished;
        await this.runOnUnfinished(async (save) => {
            // Each part gets its own attempt; one failing must not stop the other.
            const captions = await this.saveUnfinishedSubtitles(save);
            if (!save.audioPath && !save.noAudio) {
                try {
                    save.audioPath = await this.finalizeAudio(save.lectureId);
                    if (!save.audioPath) throw new Error('no WAV file was saved');
                } catch (err) {
                    console.error('[recordingSession] audio still not saved:', err);
                    save.audioProblem = storageProblemOf(err);
                    const { what, fix } = storageAdvice(save.audioProblem);
                    return `音檔還是存不了：${what}。${fix}${captions ? '' : '字幕也還沒存進資料庫。'}`;
                }
            }
            if (!captions) return '字幕還是沒有存進資料庫。請確認硬碟有空間，再試一次。';
            await this.completeUnfinished(save);
            await this.emitFinalStopToast(true);
            return undefined;
        });
        return !!before && this.unfinished === null;
    }

    /** 把音檔另存到使用者選的位置。字幕照樣存進這堂課。 */
    async copyUnfinishedAudio(destPath: string): Promise<void> {
        await this.runOnUnfinished(async (save) => {
            if (!this.recorder) throw new Error('missing audio recorder');
            let missingSec: number;
            try {
                missingSec = await this.recorder.copyTo(destPath);
            } catch (err) {
                console.error('[recordingSession] saving a copy failed:', err);
                return `沒有另存成功：${COPY_FAILED[storageProblemOf(err)]}`;
            }
            const captions = await this.saveUnfinishedSubtitles(save);
            const notes = [`檔案在 ${destPath}。`];
            if (missingSec > 0) {
                notes.push(`錄音資料夾讀不到，前面約 ${formatSpan(missingSec)}不在這個檔案裡。`);
            }
            const lostSec = this.recorder.getPersistenceStatus().lostSec;
            if (lostSec > 0) notes.push(`錄音時就已經少掉的約 ${formatSpan(lostSec)}在檔案裡是靜音。`);
            notes.push(captions ? '字幕已存進這堂課。' : '字幕還沒存進資料庫。');
            const complete = missingSec === 0 && captions;
            await this.showStorageToast({
                type: complete ? 'success' : 'warning',
                message: missingSec > 0 ? '只另存了一部分錄音' : '錄音已另存',
                detail: notes.join(''),
                durationMs: 0,
            });
            // The folder may come back with the missing part, so keep the
            // rest until the user decides.
            if (!complete) return notes.join('');
            // This one stays true whatever happens next.
            this.storageToast = null;
            markSavedElsewhere(save.lectureId, destPath);
            await this.completeUnfinished(save, 'copied');
            this.recorder.disablePersistence();
            return undefined;
        });
    }

    /** 使用者決定不存了。已經在硬碟上的部分不刪。 */
    async discardUnfinished(): Promise<void> {
        const save = this.unfinished;
        if (!save || this.unfinishedBusy) return;
        this.recorder?.disablePersistence();
        this.unfinished = null;
        void this.clearStorageToast();
        try {
            await this.saveLectureRow(save.lectureId, save.courseId, save.audioPath);
        } catch (err) {
            console.warn('[recordingSession] could not close the discarded lecture', err);
        }
        this.setState({
            stopPhase: 'done', error: undefined, unsaved: undefined,
            audioOutcome: save.audioPath ? undefined : 'discarded',
        });
        this.dispatch('stop');
    }

    /**
     * 結束錄音時等辨識把剩下的聲音轉完。
     *
     * 字幕若落後錄音（慢的電腦、電腦太忙），引擎要先消化完積壓的音訊。固定
     * 等 10 秒會把還沒辨識完的最後幾分鐘字幕丟掉（實測：積壓 4 分鐘時結束，
     * 尾段 12 分鐘沒有字幕）。所以改成：只要積壓還在減少就繼續等；連續
     * 30 秒沒有進展（引擎卡死）才放棄，錄音與已有的字幕照樣存，並明白告訴
     * 使用者最後有幾秒沒有字幕。
     */
    private async drainTranscription(): Promise<void> {
        this.untranscribedSec = 0;
        this.transcriptIncomplete = false;
        const backlog = (): number => {
            try {
                return typeof transcriptionService.getBacklogSec === 'function'
                    ? transcriptionService.getBacklogSec()
                    : 0;
            } catch {
                return 0;
            }
        };
        let done = false;
        let failure: unknown;
        const stopping = transcriptionService.stop({ keepSubtitleBridge: true }).then(
            () => {
                done = true;
            },
            (err) => {
                done = true;
                failure = err;
            },
        );
        const startedAt = Date.now();
        let lastProgressAt = startedAt;
        let best = backlog();
        try {
            while (!done) {
                await Promise.race([
                    stopping,
                    new Promise<void>((resolve) => setTimeout(resolve, 500)),
                ]);
                if (done) break;
                const now = Date.now();
                const remaining = backlog();
                if (remaining < best - 0.25) {
                    best = remaining;
                    lastProgressAt = now;
                }
                const shown = remaining >= 1 ? Math.ceil(remaining) : undefined;
                if (shown !== this.state.asrLagSec) this.setState({ asrLagSec: shown });
                if (now - lastProgressAt >= STOP_DRAIN_STALL_MS) {
                    this.transcriptIncomplete = true;
                    this.untranscribedSec = Math.ceil(remaining);
                    throw new Error(
                        `transcriptionService.stop made no progress for ${STOP_DRAIN_STALL_MS}ms`,
                    );
                }
                if (now - startedAt >= STOP_DRAIN_MAX_MS) {
                    this.transcriptIncomplete = true;
                    this.untranscribedSec = Math.ceil(remaining);
                    throw new Error(`transcriptionService.stop exceeded ${STOP_DRAIN_MAX_MS}ms`);
                }
            }
            if (failure) {
                // 收尾那一步自己報錯：最後幾句一樣沒進來。
                this.transcriptIncomplete = true;
                throw failure;
            }
        } finally {
            if (this.state.asrLagSec !== undefined) this.setState({ asrLagSec: undefined });
        }
    }

    /**
     * 結束錄音時等翻譯把剩下的句子翻完，做法比照 drainTranscription：
     * 還有句子陸續翻好就繼續等；連續 30 秒一句都沒翻完，或超過總上限才放棄，
     * 放棄時記下還有幾句沒有中文。
     */
    private async drainTranslations(): Promise<void> {
        this.untranslatedCount = 0;
        const pending = (): number | null => {
            try {
                return typeof translationPipeline.getPendingCount === 'function'
                    ? translationPipeline.getPendingCount()
                    : null;
            } catch {
                return null;
            }
        };
        if (pending() === null) {
            // 舊的替身沒有句數可問：維持原本固定 10 秒的等法。
            await withStopTimeout(translationPipeline.awaitDrain(), 'translationPipeline.awaitDrain');
            return;
        }
        let done = false;
        const draining = translationPipeline.awaitDrain().then(
            () => {
                done = true;
            },
            () => {
                done = true;
            },
        );
        const startedAt = Date.now();
        let lastProgressAt = startedAt;
        let best = pending() ?? 0;
        try {
            while (!done) {
                await Promise.race([
                    draining,
                    new Promise<void>((resolve) => setTimeout(resolve, 500)),
                ]);
                if (done) break;
                const now = Date.now();
                const remaining = pending() ?? 0;
                if (remaining < best) {
                    best = remaining;
                    lastProgressAt = now;
                }
                const shown = remaining > 0 ? remaining : undefined;
                if (shown !== this.state.translationBacklog) this.setState({ translationBacklog: shown });
                if (now - lastProgressAt >= STOP_DRAIN_STALL_MS || now - startedAt >= STOP_DRAIN_MAX_MS) {
                    this.untranslatedCount = remaining;
                    throw new Error(`translationPipeline.awaitDrain gave up with ${remaining} sentence(s) left`);
                }
            }
        } finally {
            if (this.state.translationBacklog !== undefined) this.setState({ translationBacklog: undefined });
        }
    }

    /**
     * 錄音存好之後的背景工作：摘要（有設定 AI 服務才做）與課堂索引。
     * 正常結束和當機救回都走這裡，救回的課堂才不會少了索引和摘要。
     * 不等它們跑完；失敗只記在任務清單，不影響已存好的錄音。
     */
    private async launchBackgroundTasks(
        lectureId: string,
        lectureTitle: string,
        owner: string,
        showSummaryPhase: boolean,
    ): Promise<void> {
        // ──────────────────────────────────────────────────────────────
        // Step 4 · summary — kick off background task. We do NOT await
        // — stop() should return to the user in seconds, not the 30-60s
        // a long lecture's reduce phase takes.
        // ──────────────────────────────────────────────────────────────
        try {
            // Local recording and indexing work without a cloud provider.
            // Only create a summary task if the user configured one.
            if (await resolveActiveProvider()) {
                if (showSummaryPhase) this.setState({ stopPhase: 'summary' });
                const summaryTaskId = taskTrackerService.start({
                    kind: 'summarize',
                    label: lectureTitle || '生成課堂摘要',
                    lectureId,
                });
                void this.runBackgroundSummary(summaryTaskId, lectureId);
            }
        } catch (err) {
            console.warn(
                '[recordingSession.stop] step 4 (summary kick-off) failed:',
                err,
            );
            // not fatal — review page can manually retry from the regen
            // button.
        }

        // ──────────────────────────────────────────────────────────────
        // Step 5 · index lecture — RAG embeddings. Same fire-and-forget
        // pattern as step 4.
        // ──────────────────────────────────────────────────────────────
        try {
            const indexTaskId = taskTrackerService.start({
                kind: 'index',
                label: lectureTitle || '建立課堂索引',
                lectureId,
            });
            void this.runBackgroundIndex(indexTaskId, lectureId, owner);
        } catch (err) {
            console.warn(
                '[recordingSession.stop] step 5 (index kick-off) failed:',
                err,
            );
            // not fatal — RAG retrieval will fall back to BM25 only.
        }
    }

    /** 當機救回成功後呼叫：補跑正常結束時會做的摘要與索引。 */
    async processRecoveredLecture(lectureId: string): Promise<void> {
        let title = '';
        try {
            const lecture = await (await this.storage()).getLecture(lectureId);
            title = lecture?.title?.trim() ?? '';
        } catch (err) {
            console.warn('[recordingSession] recovered lecture title lookup failed', err);
        }
        await this.launchBackgroundTasks(lectureId, title, authService.getUserIdSegment(), false);
    }

    /**
     * W17 · Emit a single coalesced toast at the end of stop(). Each
     * step-level handler stays toast-free (just console.error +
     * setState({error})) so the user sees one summary toast instead of
     * a parade of red bars when something goes wrong mid-pipeline.
     *
     * Background tasks (step 4 summary, step 5 RAG index) own their own
     * tracker.fail() bookkeeping — they intentionally do NOT route
     * through this helper, since they fire long after stop() resolves.
     */
    private async emitFinalStopToast(segmentSaved: boolean): Promise<void> {
        const { stopPhase } = this.state;
        const lostSec = this.recorder?.getPersistenceStatus?.().lostSec ?? 0;
        // Only emit once we've reached a terminal stopPhase. Anything
        // else is a programming error in stop()'s control flow.
        if (stopPhase !== 'failed' && stopPhase !== 'done') return;
        try {
            const toast = await this.toast();
            if (stopPhase === 'failed') {
                toast.warning('錄音儲存發生問題', this.describeFailedSave(segmentSaved));
            } else if (lostSec > 0) {
                const notes = [
                    `硬碟寫不進去時，有約 ${formatSpan(lostSec)}的聲音沒有存到，在錄音裡會是靜音。`,
                    this.transcriptIncomplete ? '最後幾句可能還沒有字幕。' : '字幕已儲存。',
                ];
                if (this.untranslatedCount > 0) {
                    notes.push(`另有 ${this.untranslatedCount} 句還沒有中文翻譯。`);
                }
                toast.show({
                    type: 'warning',
                    message: '錄音已儲存，但中間少了一段聲音',
                    detail: notes.join(''),
                    durationMs: 0,
                });
            } else if (this.transcriptIncomplete) {
                const minutes = Math.floor(this.untranscribedSec / 60);
                const seconds = this.untranscribedSec % 60;
                const span = minutes > 0 ? `${minutes} 分 ${seconds} 秒` : `${seconds} 秒`;
                const translationNote =
                    this.untranslatedCount > 0 ? `另有 ${this.untranslatedCount} 句還沒有中文翻譯。` : '';
                // 少了字幕要讓使用者回來時看得到，所以不自動消失。
                toast.show({
                    type: 'warning',
                    message: '錄音已完整儲存，最後一段還沒有字幕',
                    detail:
                        (this.untranscribedSec > 0
                            ? `最後約 ${span} 的錄音來不及轉成字幕（電腦太忙）。`
                            : '辨識在收尾時沒有回應，最後幾句可能沒有轉成字幕。') +
                        '聲音都在，可以在這堂課的回放頁按「補上字幕」。' +
                        translationNote,
                    durationMs: 0,
                });
            } else if (this.untranslatedCount > 0) {
                toast.show({
                    type: 'warning',
                    message: `錄音與字幕已儲存，最後 ${this.untranslatedCount} 句還沒有中文翻譯`,
                    detail: '翻譯來不及做完。英文字幕都在，可以在這堂課的回放頁按「補上譯文」。',
                    durationMs: 0,
                });
            } else {
                toast.success(
                    '錄音已儲存',
                    '字幕已儲存，可在任務清單查看背景處理進度。',
                );
            }
        } catch (err) {
            console.warn(
                '[recordingSession.stop] final toast emit failed:',
                err,
            );
        }
    }

    /** 只講真的發生的事：哪些已經存好，哪些還沒有、還留在哪裡。 */
    private describeFailedSave(subtitlesSaved: boolean): string {
        const { unsaved, error } = this.state;
        if (!this.failedAudio) {
            return subtitlesSaved
                ? `音檔和字幕已存好，但課堂資料還沒更新。（${error ?? ''}）`
                : `只存好一部分：音檔已存好，字幕還沒存進資料庫。（${error ?? ''}）`;
        }
        const { what, fix } = storageAdvice(this.failedAudio);
        const left: string[] = [];
        if (unsaved && unsaved.diskSec >= 1) left.push(`${formatSpan(unsaved.diskSec)}在錄音資料夾裡`);
        if (unsaved && unsaved.memorySec >= 1) {
            left.push(`${formatSpan(unsaved.memorySec)}只在記憶體，關掉 App 就會不見`);
        }
        return [
            `音檔還沒存好：${what}。${fix}`,
            left.length ? `還留著的聲音：${left.join('，')}。` : '',
            subtitlesSaved ? '字幕已存好。' : '字幕也還沒存進資料庫。',
        ].join('');
    }

    /**
     * Step 4 background task — pull subtitles from storage, run them
     * through `summarizeStream`, persist the resulting note, and update
     * the task tracker with progress along the way.
     *
     * Failure is captured in the tracker only — `stop()` already
     * resolved by the time we get here. ReviewPage's note tab is
     * responsible for surfacing retry UI to the user.
     */
    private async runBackgroundSummary(
        taskId: string,
        lectureId: string,
    ): Promise<void> {
        // cp75.35 (Audit 8) — share one AbortController across all 4
        // parallel LLM calls. cp75.14's dedup logic in taskTrackerService
        // matches by (kind, lectureId); cp75.32 fanned out summarize +
        // segmentSections + generateQA + extractActionItems into 4
        // independent promises that share THIS task entry. Without the
        // controller, cancelling the task (via dedup or user action)
        // only flips the task's status — the 4 underlying promises keep
        // running and racing whatever fresh tasks the supersedor
        // launched.
        //
        // We subscribe to taskTrackerService and abort the controller
        // when this task transitions to `cancelled` or `failed`. The
        // signal is threaded into all 4 tasks.ts call sites; tasks.ts
        // already supports `signal` and propagates AbortError.
        const ac = new AbortController();
        const offTaskTrackerSub = taskTrackerService.subscribe((tasks) => {
            const me = tasks.find((t) => t.id === taskId);
            if (!me) return;
            // ac.abort() is idempotent — repeat calls on an already-
            // aborted controller are a no-op, so no need to pre-check.
            if (me.status === 'cancelled' || me.status === 'failed') {
                ac.abort();
            }
        });
        try {
            return await this._runBackgroundSummaryInner(
                taskId,
                lectureId,
                ac.signal,
            );
        } finally {
            offTaskTrackerSub();
        }
    }

    private async _runBackgroundSummaryInner(
        taskId: string,
        lectureId: string,
        signal: AbortSignal,
    ): Promise<void> {
        try {
            const storage = await this.storage();
            const subs = await storage
                .getSubtitles(lectureId)
                .catch(() => [] as Awaited<ReturnType<typeof storage.getSubtitles>>);
            // Build the source text. Prefer English (richer transcript);
            // fall back to zh per-row when text_en is empty so we still
            // produce *something* for the user.
            const text = subs
                .map((s) => s.text_en || s.text_zh || '')
                .filter(Boolean)
                .join('\n');

            // cp75.17 — also build a TIMESTAMPED transcript for the
            // segmentation pass. The segmenter needs `[mm:ss]` prefixes
            // so it can pin the section start to a real moment in the
            // recording.
            //
            // cp75.18 — three-way normalisation. Subtitle rows can be in
            // any of three historical shapes (column type is just REAL):
            //   - **relative seconds** (modern):  0..5525
            //   - **absolute Unix seconds** (legacy): 1.7e9 (~2026)
            //   - **absolute Unix ms** (very legacy): 1.7e12
            // We can't use `subtitleTimestamp.toRelativeSeconds` here
            // because it conflates absolute-seconds and absolute-ms via
            // a single 1e9 cutoff, treating both as ms — which is wrong
            // for the absolute-seconds case (gives a negative result
            // ~31 years off). Inline a 3-way detector instead.
            const firstTs = subs.length > 0 ? subs[0].timestamp : 0;
            const normalizeTs: (t: number) => number =
                firstTs >= 1_000_000_000_000
                    ? // Absolute Unix ms.
                      (t) => Math.max(0, (t - firstTs) / 1000)
                    : firstTs >= 1_000_000_000
                      ? // Absolute Unix seconds.
                        (t) => Math.max(0, t - firstTs)
                      : // Already relative seconds.
                        (t) => Math.max(0, t);
            const transcriptWithTs = subs
                .map((s) => {
                    const txt = (s.text_en || s.text_zh || '').trim();
                    if (!txt) return '';
                    const ts = Math.floor(normalizeTs(s.timestamp));
                    const mm = Math.floor(ts / 60).toString().padStart(2, '0');
                    const ss = Math.floor(ts % 60).toString().padStart(2, '0');
                    return `[${mm}:${ss}] ${txt}`;
                })
                .filter(Boolean)
                .join('\n');

            // Don't waste an LLM call on a 5-second test ping.
            // 100 chars ≈ one short paragraph, which matches the
            // PHASE-7-PLAN §S2.3 minimum.
            if (text.trim().length < 100) {
                taskTrackerService.complete(taskId);
                return;
            }

            taskTrackerService.update(taskId, { status: 'running' });

            // cp75.1: derive summary output language from user's target_language
            // setting instead of hardcoding 'zh'. Mirrors H18ReviewPage's
            // runSummary logic so the live stop pipeline and the manual
            // ReviewPage retry stay consistent.
            let summaryLang: 'zh' | 'en' = 'zh';
            try {
                const storage2 = await this.storage();
                const settings = await storage2.getAppSettings();
                const tgt = settings?.translation?.target_language || 'zh-TW';
                summaryLang = tgt.startsWith('zh') ? 'zh' : 'en';
            } catch {
                /* fall through with 'zh' default */
            }

            let fullSummary = '';
            let mapTotal = 0;
            let reduceChunks = 0;
            // cp75.16 — accumulator for streaming map-phase deltas. Each
            // section contributes up to MAP_SECTION_PROGRESS_CAP_CHARS of
            // its streamed bytes toward the map-phase progress slice;
            // capping per-section avoids one chatty section dominating the
            // bar (and avoids retry-emitted bytes overcounting).
            const mapSectionChars: Record<number, number> = {};
            const MAP_SECTION_PROGRESS_CAP_CHARS = 600;

            // cp75.14 phase-aware progress mapping. Old: only `reduce-delta`
            // moved the bar (cap 0.95) → user saw 0% during the entire map
            // phase, then a sudden jump to 95% in a couple of seconds.
            //
            // cp75.16 — added map-section-delta to drive map-phase smooth
            // motion. Map slice splits each section into a bytes-driven
            // ramp [up to cap] + a hard step on map-section-done.
            //
            // Weights:
            //   map phase     0% → 50%   (delta bytes within sections,
            //                              snapping to clean per-section
            //                              boundaries on map-section-done)
            //   reduce phase  50% → 95%  (asymptotic via reduce-delta count)
            //   db save       95% → 99%
            //   complete      99% → 100% (taskTrackerService.complete)
            //
            // Asymptotic reduce mapping: progress = 0.5 + 0.45 × (1 - 1/(1+k×0.15))
            // — keeps moving even when the model emits 100+ deltas, never
            // hits the wall at exactly 0.95.
            const computeMapProgress = (): number => {
                if (mapTotal <= 0) return 0.05;
                let acc = 0;
                for (let i = 1; i <= mapTotal; i++) {
                    const c = mapSectionChars[i] ?? 0;
                    acc += Math.min(1, c / MAP_SECTION_PROGRESS_CAP_CHARS);
                }
                const frac = Math.min(1, acc / mapTotal);
                return 0.05 + 0.4 * frac;
            };

            // Look up duration ONCE up-front — both segmentation (for
            // timestamp clamping) and the post-loop section merge need
            // it, and a single read is cheaper than two.
            let lectureDurationSec = 0;
            try {
                const lec = await storage.getLecture(lectureId);
                lectureDurationSec = lec?.duration ?? 0;
            } catch {
                /* fall back to 0 — segmenter still produces useful TOC */
            }

            // cp75.17 — Section segmentation runs in PARALLEL with the
            // summary. Conceptually they answer different questions:
            //   summary → "what did the lecture teach?"
            //   sections → "where in the recording does each topic
            //              start, so the user can jump to it?"
            // Pre cp75.17 we abused summary's `## headings` for the TOC,
            // which produced a study-note structure (Overview / Examples /
            // Q&A) instead of a temporal one (presenter A / instructor /
            // Q&A). Running the segmenter as a separate LLM call with a
            // dedicated prompt fixes that without serialising — both
            // calls go to the same provider but we don't block one on
            // the other.
            //
            // Failure of the segmenter falls back to summary's ##
            // headings (still better than empty TOC). Catch is nested
            // here so it can't take down the whole runBackgroundSummary.
            const { segmentSections, generateQA, extractActionItems } =
                await import('./llm/tasks');
            // IIFE wrapper handles both sync throws (e.g. segmentSections
            // missing in older test stubs) and async rejections in one
            // place — the parallel call must never propagate, falling
            // back to ## heading extraction is always preferable to
            // failing the whole summarise.
            const segmentationPromise: Promise<Section[] | null> = (async () => {
                if (transcriptWithTs.length < 100) return null;
                try {
                    return await segmentSections({
                        transcript: transcriptWithTs,
                        language: summaryLang,
                        durationSec: lectureDurationSec,
                        signal,
                    });
                } catch (err) {
                    console.warn(
                        '[recordingSession] segmentSections failed, falling back to summary ## headings:',
                        err,
                    );
                    return null;
                }
            })();

            // cp75.32 — Q&A + action-items extraction also run in PARALLEL
            // with summarize / segmentSections. Three independent LLM
            // calls firing concurrently keeps the user's wall-clock for
            // "stop → review fully populated" close to the slowest single
            // call rather than the sum of all four. Failures graceful-
            // fallback to []; like sections, Q&A is best-effort and must
            // never bring down runBackgroundSummary.
            const qaPromise: Promise<QARecord[]> = (async () => {
                if (transcriptWithTs.length < 100) return [];
                try {
                    return await generateQA({
                        transcript: transcriptWithTs,
                        language: summaryLang,
                        signal,
                    });
                } catch (err) {
                    console.warn(
                        '[recordingSession] generateQA failed:',
                        err,
                    );
                    return [];
                }
            })();
            const actionItemsPromise: Promise<ActionItem[]> = (async () => {
                if (transcriptWithTs.length < 100) return [];
                try {
                    return await extractActionItems({
                        transcript: transcriptWithTs,
                        language: summaryLang,
                        durationSec: lectureDurationSec,
                        signal,
                    });
                } catch (err) {
                    console.warn(
                        '[recordingSession] extractActionItems failed:',
                        err,
                    );
                    return [];
                }
            })();

            for await (const event of summarizeStream({
                content: text,
                language: summaryLang,
                signal,
            })) {
                if (event.phase === 'map-start') {
                    mapTotal = event.sectionCount ?? 0;
                    taskTrackerService.update(taskId, {
                        progress: 0.05,
                        status: 'running',
                    });
                } else if (
                    event.phase === 'map-section-delta' &&
                    typeof event.delta === 'string'
                ) {
                    const idx = event.sectionIndex ?? 0;
                    if (idx > 0) {
                        mapSectionChars[idx] =
                            (mapSectionChars[idx] ?? 0) + event.delta.length;
                        taskTrackerService.update(taskId, {
                            progress: computeMapProgress(),
                            status: 'running',
                        });
                    }
                } else if (event.phase === 'map-section-done') {
                    const idx = event.sectionIndex ?? 0;
                    if (idx > 0) {
                        mapSectionChars[idx] = MAP_SECTION_PROGRESS_CAP_CHARS;
                    }
                    taskTrackerService.update(taskId, {
                        progress: computeMapProgress(),
                        status: 'running',
                    });
                } else if (event.phase === 'reduce-start') {
                    taskTrackerService.update(taskId, {
                        progress: 0.5,
                        status: 'running',
                    });
                } else if (
                    event.phase === 'reduce-delta' &&
                    typeof event.delta === 'string'
                ) {
                    fullSummary += event.delta;
                    reduceChunks += 1;
                    const reduceShare =
                        0.45 *
                        (1 - 1 / (1 + reduceChunks * 0.15));
                    taskTrackerService.update(taskId, {
                        progress: Math.min(0.95, 0.5 + reduceShare),
                        status: 'running',
                    });
                } else if (
                    event.phase === 'done' &&
                    typeof event.fullText === 'string'
                ) {
                    fullSummary = event.fullText;
                }
            }
            // Pre-save signal so the bar visibly moves out of 95%.
            taskTrackerService.update(taskId, {
                progress: 0.97,
                status: 'running',
            });

            // Persist into the note row. Merge with whatever's already
            // there (qa_records, sections from a prior run) so we don't
            // wipe user work when re-summarising.
            //
            // cp75.14 — extract `## Heading` sections from the markdown
            // body so the ReviewPage left-rail TOC ("章節 · N") actually
            // shows entries. Before this we always wrote `[]` and the
            // TOC was permanently empty even though the markdown had
            // proper headings.
            try {
                const existing = await storage.getNote(lectureId);
                const now = new Date().toISOString();

                // cp75.17 — prefer segmentation result; fall back through
                // summary's ## headings; finally keep existing sections
                // (so re-running summarise doesn't wipe a good prior TOC
                // when both LLM paths fail).
                const segmented = await segmentationPromise;
                let sections: Section[];
                if (segmented && segmented.length > 0) {
                    sections = segmented;
                } else {
                    const { mergeExtractedSections } = await import(
                        '../utils/summaryStructure'
                    );
                    sections = mergeExtractedSections(
                        fullSummary,
                        lectureDurationSec,
                        existing?.sections ?? [],
                    );
                }

                // cp75.32 — fan in Q&A + action items. Both promises
                // already swallow their own errors, so awaiting them is
                // never observable as a throw here. If a generation
                // returned nothing AND we have a prior set, prefer the
                // prior set (re-running summarise should not wipe the
                // user's existing Q&A on a flaky model output).
                const newQa = await qaPromise;
                const finalQa: QARecord[] =
                    newQa.length > 0
                        ? newQa
                        : existing?.qa_records ?? [];
                const newActionItems = await actionItemsPromise;
                const finalActionItems: ActionItem[] =
                    newActionItems.length > 0
                        ? newActionItems
                        : existing?.action_items ?? [];

                await storage.saveNote({
                    lecture_id: lectureId,
                    title: existing?.title ?? '',
                    summary: fullSummary,
                    sections,
                    qa_records: finalQa,
                    action_items: finalActionItems,
                    generated_at: now,
                });
            } catch (err) {
                console.error(
                    '[recordingSession.runBackgroundSummary] saveNote failed:',
                    err,
                );
                // Surface as a failed task — but the summary text is
                // gone unless we also store it elsewhere; today we don't.
                taskTrackerService.fail(
                    taskId,
                    err instanceof Error
                        ? err.message
                        : '保存筆記失敗',
                );
                return;
            }

            taskTrackerService.complete(taskId);
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            taskTrackerService.fail(taskId, msg);
        }
    }

    /**
     * Step 5 background task — run RAG indexing for the lecture, with
     * progress reported into the task tracker. A failed index must
     * not affect the already saved recording.
     */
    private async runBackgroundIndex(
        taskId: string,
        lectureId: string,
        owner: string,
    ): Promise<void> {
        try {
            taskTrackerService.update(taskId, { status: 'running' });

            const { ragService } = await import('./ragService');

            // A recording only updates the transcript. The PDF may already
            // have been indexed while the microphone was running.
            const storage = await this.storage();
            if (owner !== authService.getUserIdSegment()) throw new Error('帳號已切換');
            const subs = await storage.getSubtitles(lectureId);
            if (owner !== authService.getUserIdSegment()) throw new Error('帳號已切換');
            const transcriptText = subs
                .map((s) => s.fine_text || s.text_en || s.fine_translation || s.text_zh || '')
                .filter(Boolean)
                .join('\n');

            const result = await ragService.indexLecture(
                lectureId,
                null,
                transcriptText,
                (progress) => {
                    // IndexingProgress.{stage,current,total}; map to 0..1.
                    if (progress.total > 0) {
                        const p = Math.min(
                            0.99,
                            progress.current / progress.total,
                        );
                        taskTrackerService.update(taskId, {
                            progress: p,
                            status: 'running',
                        });
                    }
                },
            );

            if (!result.success) throw new Error('無法更新課堂索引');
            taskTrackerService.complete(taskId);
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            taskTrackerService.fail(taskId, msg);
        }
    }

    subscribe(cb: (state: RecordingSessionState) => void): () => void {
        this.subscribers.add(cb);
        // Push current state immediately so a late subscriber doesn't
        // miss the snapshot it needed to render with.
        try {
            cb(this.getState());
        } catch (err) {
            console.warn('[recordingSessionService] subscriber threw on initial fire:', err);
        }
        return () => {
            this.subscribers.delete(cb);
        };
    }

    getState(): RecordingSessionState {
        // Defensive copy — segments[] is the only reference type that
        // could leak mutation. Spread the array; `error/stopPhase/etc`
        // are primitives.
        return { ...this.state, segments: [...this.state.segments] };
    }

    /**
     * TEST-ONLY. Production code MUST NOT call this — bypasses the
     * stop pipeline and will leak the AudioRecorder if a session is
     * live. Wired into setup.ts beforeEach via registerSingletonReset.
     */
    reset(): void {
        // Tear down listeners + timers without trying to clean up
        // anything async; tests want sync state.
        this.cleanupListeners();
        this.stopElapsedTimer();
        recordingSessionSafetyService.stop();
        this.startInProgress = null;
        this.resetCount++;
        this.recorder = null;
        this.micTrack = null;
        this.lastInputSnapshot = null;
        this.visibilityHidden = false;
        this.visibilityHiddenAt = null;
        this.storageCache = null;
        // cp75.22 — pause-time accounting must not leak across resets.
        this.pauseStartedAtMs = null;
        this.totalPausedMs = 0;
        this.unfinished = null;
        this.state = { ...INITIAL_STATE, segments: [] };
        // NOTE: subscribers Set is intentionally NOT cleared. Tests
        // that subscribe register their own cleanup; clearing here
        // would surprise tests that subscribe during beforeAll.
    }

    /** A successful close requires the same durable data as Stop. In
     *  particular, a PCM flush alone must never mark a lecture completed. */
    async mustFinalizeSync(): Promise<boolean> {
        const { status, stopPhase, lectureId } = this.getState();
        if (status === 'idle') return true;
        if (status === 'stopped') return stopPhase !== 'failed';
        if (status === 'stopping') return false;
        await this.finishRecording(true);
        // 錄音存好但最後一段沒有字幕：不算「完整存好」，讓視窗留著給使用者看通知。
        // 再按一次關閉時狀態已是 stopped，會直接關。
        return this.state.lectureId === lectureId &&
            this.state.status === 'stopped' && this.state.stopPhase === 'done' &&
            !this.transcriptIncomplete && this.untranslatedCount === 0;
    }

    // ─── Internals ──────────────────────────────────────────────────────

    private setState(patch: Partial<RecordingSessionState>): void {
        this.state = { ...this.state, ...patch };
        const snapshot = this.getState();
        this.subscribers.forEach((cb) => {
            try {
                cb(snapshot);
            } catch (err) {
                console.warn('[recordingSessionService] subscriber threw:', err);
            }
        });
    }

    private dispatch(kind: 'start' | 'pause' | 'resume' | 'stop'): void {
        if (typeof window === 'undefined') return;
        const lectureId = this.state.lectureId;
        const courseId = this.state.courseId;
        if (!lectureId || !courseId) return;
        const detail: RecordingChangeDetail = { kind, lectureId, courseId };
        try {
            window.dispatchEvent(
                new CustomEvent(RECORDING_CHANGE_EVENT, { detail }),
            );
        } catch (err) {
            console.warn('[recordingSessionService] dispatch failed:', err);
        }
    }

    private startElapsedTimer(): void {
        this.stopElapsedTimer();
        this.elapsedTimer = setInterval(() => {
            const t0 = this.state.sessionStartMs;
            if (typeof t0 !== 'number') return;
            // cp75.22 — pause-aware elapsed. wall = Date.now() - t0,
            // live = wall − totalPausedMs. We never start the timer
            // during `paused`, so pauseStartedAtMs is always null when
            // this fires; the running pause window is captured in
            // `resume()` before this resumes ticking.
            const wallElapsed = Date.now() - t0;
            const liveElapsed = wallElapsed - this.totalPausedMs;
            const elapsed = Math.max(0, liveElapsed / 1000);
            this.setState({
                elapsed,
                asrLagSec: this.currentAsrLagSec(),
                audioGapSec: this.currentAudioGapSec(elapsed),
            });
        }, ELAPSED_TICK_MS);
    }

    /** 計時 − 實際錄到的聲音長度。不到門檻回 undefined；取整到 5 秒。 */
    private currentAudioGapSec(elapsedSec: number): number | undefined {
        let captured: number | undefined;
        try {
            captured = this.recorder?.getRecordingInfo?.()?.duration;
        } catch {
            captured = undefined;
        }
        // 還沒收到第一塊聲音時不判斷（裝置啟動需要一點時間）。
        if (typeof captured !== 'number' || !Number.isFinite(captured)) return undefined;
        const gap = elapsedSec - captured;
        return gap >= AUDIO_GAP_NOTICE_SEC ? Math.round(gap / 5) * 5 : undefined;
    }

    /** 落後不到門檻回 undefined；超過則取整到 5 秒，避免數字一直跳。 */
    private currentAsrLagSec(): number | undefined {
        let lag = 0;
        try {
            lag = typeof transcriptionService.getBacklogSec === 'function'
                ? transcriptionService.getBacklogSec()
                : 0;
        } catch {
            lag = 0;
        }
        return lag >= ASR_LAG_NOTICE_SEC ? Math.round(lag / 5) * 5 : undefined;
    }

    private stopElapsedTimer(): void {
        if (this.elapsedTimer) {
            clearInterval(this.elapsedTimer);
            this.elapsedTimer = null;
        }
    }

    // Native appends and cleanup for a given lecture must reach disk in
    // order. A rejected write must not prevent later captions from saving.
    private queueTranscriptWrite(lectureId: string, write: () => Promise<void>): Promise<void> {
        const prior = this.transcriptWrites.get(lectureId) ?? Promise.resolve();
        const next = prior.then(write).catch((err) => {
            console.warn('[recordingSession] transcript backup failed', err);
        });
        this.transcriptWrites.set(lectureId, next);
        void next.then(() => {
            if (this.transcriptWrites.get(lectureId) === next) this.transcriptWrites.delete(lectureId);
        });
        return next;
    }

    private attachSubtitleSubscriber(): void {
        if (this.subtitleUnsub) return;
        this.subtitleUnsub = subtitleService.subscribe((sub: SubtitleState) => {
            // Map SubtitleSegment[] → RecordingSegment[]. Live segments
            // store `startTime/endTime` as **wall-clock ms**; convert to
            // session-relative ms here so RecordingSegment is consistent.
            const { lectureId, status, sessionStartMs, stopPhase } = this.state;
            const sessionStart = sessionStartMs ?? 0;
            const segments: RecordingSegment[] = sub.segments.map(
                (seg: SubtitleSegment) => ({
                    id: seg.id,
                    lectureId: this.state.lectureId ?? '',
                    startMs: Math.max(0, seg.startTime - sessionStart),
                    endMs: Math.max(0, seg.endTime - sessionStart),
                    textEn:
                        seg.fineText ?? seg.roughText ?? seg.displayText ?? '',
                    textZh:
                        seg.fineTranslation ??
                        seg.roughTranslation ??
                        seg.displayTranslation,
                }),
            );
            // Partial hypotheses update only currentText. Persist committed
            // sentences and later changes with the same id, so recovery
            // keeps the latest translation without duplicating the sentence.
            if (lectureId && (status === 'recording' || status === 'paused' ||
                (status === 'stopping' && stopPhase === 'transcribe'))) {
                segments.forEach((seg, i) => {
                    const old = this.state.segments[i];
                    if (old?.id === seg.id && old.textEn === seg.textEn &&
                        old.textZh === seg.textZh && old.startMs === seg.startMs) return;
                    const segment = transcriptFields(sub.segments[i], i, lectureId, sessionStart);
                    void this.queueTranscriptWrite(lectureId, () =>
                        invoke<void>('append_transcript_segment', { lectureId, segment }),
                    );
                });
            }
            this.setState({
                segments,
                currentText: sub.currentText,
            });
        });
    }

    /** S1.6 — visibilitychange. */
    private attachVisibilityListener(): void {
        if (typeof document === 'undefined') return;
        if (this.visibilityAttached) return;
        document.addEventListener('visibilitychange', this.onVisibilityChange);
        this.visibilityAttached = true;
    }

    private detachVisibilityListener(): void {
        if (typeof document === 'undefined') return;
        if (!this.visibilityAttached) return;
        document.removeEventListener('visibilitychange', this.onVisibilityChange);
        this.visibilityAttached = false;
    }

    private readonly onVisibilityChange = (): void => {
        if (typeof document === 'undefined') return;
        if (document.visibilityState === 'hidden') {
            this.visibilityHidden = true;
            this.visibilityHiddenAt = Date.now();
            return;
        }
        // visibilityState becomes 'visible'.
        if (!this.visibilityHidden) return;
        const hiddenAt = this.visibilityHiddenAt;
        this.visibilityHidden = false;
        this.visibilityHiddenAt = null;
        if (hiddenAt === null) return;
        const elapsedHidden = Date.now() - hiddenAt;
        if (elapsedHidden < VISIBILITY_SLEEP_THRESHOLD_MS) return;
        // Only worry about live recordings.
        if (this.state.status !== 'recording') return;
        // The mic survived? Nothing to warn about.
        if (this.micTrack && this.micTrack.readyState !== 'ended') return;
        // OK, mic is dead AND we were hidden long enough that this looks
        // like a real OS sleep — alert the user.
        const minutes = Math.max(1, Math.round(elapsedHidden / 60_000));
        void this.toast().then((toast) =>
            toast.warning(
                '錄音可能因系統 sleep 中斷',
                `麥克風在約 ${minutes} 分鐘前停止。請去 Review 確認。`,
            ),
        );
    };

    /** W15 — MediaStreamTrack.onended.
     *  AudioRecorder doesn't (yet) expose its MediaStream publicly; we
     *  reach in via a private-field cast. When AudioRecorder gains a
     *  `getMediaStream()` accessor (Sprint 1 follow-up), drop the cast. */
    private attachMicTrackListener(): void {
        if (!this.recorder) return;
        const recorderInternal = this.recorder as unknown as {
            mediaStream?: MediaStream | null;
        };
        const stream = recorderInternal.mediaStream ?? null;
        const track = stream?.getAudioTracks?.()[0] ?? null;
        this.micTrack = track;
        if (!this.micTrack) return;
        this.micTrack.addEventListener('ended', this.onTrackEnded);
    }

    private detachMicTrackListener(): void {
        if (this.micTrack) {
            this.micTrack.removeEventListener('ended', this.onTrackEnded);
            this.micTrack = null;
        }
    }

    private readonly onTrackEnded = (): void => {
        if (this.state.status !== 'recording' && this.state.status !== 'paused') {
            return;
        }
        // Don't auto-stop — the user might want a moment to decide
        // whether to keep the partial. Just record the error and warn.
        this.setState({ error: 'mic ended unexpectedly' });
        void this.toast().then((toast) =>
            toast.warning(
                '麥克風中斷',
                '錄音裝置失去連線。建議結束錄音以保留現有字幕。',
            ),
        );
    };

    /** S1.14 — recordingDeviceMonitor (pure helper) integration.
     *  Subscribes to navigator.mediaDevices.devicechange and feeds the
     *  resulting label diff through `buildDeviceChangeWarning`. */
    private deviceChangeHandler: (() => void) | null = null;

    private attachDeviceMonitor(): void {
        if (typeof navigator === 'undefined') return;
        const md = (navigator as Navigator).mediaDevices;
        if (!md || typeof md.addEventListener !== 'function') return;
        if (this.deviceChangeHandler) return;
        this.deviceChangeHandler = () => {
            // cp75: respect settings.audio.auto_switch_detection. The toggle
            // existed in PAudio (ProfilePanes) since cp70a but the handler
            // never read it — turning it off did nothing. Lazy-import the
            // storage service so test environments without it don't break.
            void (async () => {
                try {
                    const { storageService } = await import('./storageService');
                    const settings = await storageService.getAppSettings();
                    if (settings?.audio?.auto_switch_detection === false) {
                        return; // user explicitly disabled monitoring
                    }
                } catch {
                    // Could not read settings — default to monitoring on.
                }

                // Re-query device info from the recorder. If the active
                // input changed, surface a toast.
                const info = this.recorder?.getInputDeviceInfo();
                if (!info) return;
                const next: RecordingInputSnapshot = {
                    label: info.label,
                    sampleRate: info.sampleRate,
                };
                const warning = buildDeviceChangeWarning(
                    this.lastInputSnapshot,
                    next,
                );
                this.lastInputSnapshot = next;
                if (!warning) return;
                void this.toast().then((toast) =>
                    toast.warning(warning.message, warning.detail),
                );
            })();
        };
        md.addEventListener('devicechange', this.deviceChangeHandler);
    }

    private detachDeviceMonitor(): void {
        if (typeof navigator === 'undefined') return;
        const md = (navigator as Navigator).mediaDevices;
        if (!md || typeof md.removeEventListener !== 'function') return;
        if (!this.deviceChangeHandler) return;
        md.removeEventListener('devicechange', this.deviceChangeHandler);
        this.deviceChangeHandler = null;
    }

    private cleanupListeners(): void {
        // 每一條結束的路（正常存好、各步失敗、開始失敗、測試重設）都會經過這裡。
        releaseAsr('recording');
        if (this.subtitleUnsub) {
            try {
                this.subtitleUnsub();
            } catch {
                /* swallow */
            }
            this.subtitleUnsub = null;
        }
        this.detachMicTrackListener();
        this.detachDeviceMonitor();
        this.detachVisibilityListener();
        // cp75.22 — drop the subtitleService singleton's segment buffer
        // after we have unsubscribed. Done here (rather than at the
        // very end of stop()) so every cleanup path — happy 6-step
        // pipeline, fatal step-2 abort, fatal step-3 abort, and the
        // try/catch around _doStart — converges on a clean singleton.
        // The next start() will also call clear() defensively, so this
        // is double-belt-and-braces. Audit 3.2.
        try {
            subtitleService.clear();
        } catch (err) {
            console.warn(
                '[recordingSession] subtitleService.clear during cleanup failed:',
                err,
            );
            // Non-fatal — `_doStart` clear is the second line of defense.
        }
    }

    // ─── TEST-ONLY helpers (used by recordingSessionService.test.ts) ───
    /** @internal Inject a fake mic track for W15 tests. Not part of the
     *  public contract — production code never sets this. */
    public _setMicTrackForTest(track: MediaStreamTrack | null): void {
        this.detachMicTrackListener();
        this.micTrack = track;
        if (track) {
            track.addEventListener('ended', this.onTrackEnded);
        }
    }

    /** @internal Force state for tests that need to assert downstream
     *  effects (e.g. visibilitychange behaviour while recording). */
    public _setStateForTest(patch: Partial<RecordingSessionState>): void {
        this.setState(patch);
    }
}

export const recordingSessionService: RecordingSessionService &
    RecordingSessionServiceImpl = new RecordingSessionServiceImpl();

// S0.14 wiring is opt-in: tests `import { registerSingletonReset } from
// '../test/setup'` and call `registerSingletonReset(() =>
// recordingSessionService.reset())` themselves in their setup file.
// We don't auto-register here because that would import test infra at
// production runtime — see PHASE-7-PLAN §S0.14 "妥協方案" note.
