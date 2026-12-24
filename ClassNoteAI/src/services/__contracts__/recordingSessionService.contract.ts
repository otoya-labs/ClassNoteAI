/**
 * Recording Session Service — type-only contract.
 *
 * Sprint 1 (Phase 7) introduces a centralised state machine that owns the
 * full recording lifecycle: idle → recording → paused → stopping (6-step
 * pipeline) → stopped. UI components subscribe to the state and dispatch
 * commands via this interface; they MUST NOT poke at internal recorders /
 * transcript stores directly.
 *
 * This module is type-only. No runtime singleton lives here — implementation
 * is wired up under `src/services/recordingSessionService.ts` (Sprint 1).
 */

import type { StorageProblem } from '../recordingStorage';

export type RecordingStatus =
  | 'idle'
  | 'recording'
  | 'paused'
  | 'stopping'
  | 'stopped';

/**
 * Six-phase pipeline executed when the user stops a recording.
 * Phases run sequentially up to `done`; `failed` is a terminal error state
 * surfaced through {@link RecordingSessionState.error}.
 */
export type StopPhase =
  | 'transcribe'
  | 'segment'
  | 'index'
  | 'summary'
  | 'done'
  | 'failed';

export interface RecordingSegment {
  id: string;
  lectureId: string;
  startMs: number;
  endMs: number;
  textEn?: string;
  textZh?: string;
}

/** 錄音中寫不進硬碟。錄音還在繼續，聲音先留在記憶體。 */
export interface RecordingStorageAlert {
  problem: StorageProblem;
  /** 只在記憶體、還沒寫進硬碟的秒數。 */
  unsavedSec: number;
  /** 這次錄音到目前為止救不回來的秒數。 */
  lostSec: number;
}

/** 結束後還沒存好的東西。存好或使用者放棄之前都留著，可以再試。 */
export interface UnsavedRecording {
  /** 音檔沒存好的原因；undefined 代表音檔已經存好，缺的是資料庫那邊。 */
  audioProblem?: StorageProblem;
  /** 已經在錄音資料夾裡的秒數。 */
  diskSec: number;
  /** 只在記憶體的秒數，關掉 App 就沒有了。 */
  memorySec: number;
  subtitlesSaved: boolean;
  subtitleCount: number;
  /** 正在重試或另存。 */
  busy?: boolean;
  /** 上一次重試或另存沒成功的說明。 */
  lastError?: string;
}

export interface RecordingSessionState {
  status: RecordingStatus;
  lectureId?: string;
  courseId?: string;
  segments: RecordingSegment[];
  /** Live ASR text not yet committed to a {@link RecordingSegment}. */
  currentText: string;
  /** Seconds since {@link sessionStartMs} (monotonic, paused-aware). */
  elapsed: number;
  stopPhase?: StopPhase;
  sessionStartMs?: number;
  /** 字幕落後錄音的秒數；落後不到 10 秒不設（不打擾使用者）。錄音本身不受影響。 */
  asrLagSec?: number;
  /** 結束錄音時還在等翻譯的句數（畫面用來說明為什麼還在儲存）。 */
  translationBacklog?: number;
  /**
   * 實際錄到的聲音比計時少了幾秒（電腦太忙時音訊可能中斷）。少於 15 秒不設。
   * 計時是照時鐘走的，聲音長度是照實際收到的樣本算的，兩者差太多代表有聲音沒錄到。
   */
  audioGapSec?: number;
  /** 安全閥：靜音太久，正在詢問要不要結束。deadlineMs 到了沒回應就自動結束並儲存。 */
  safetyPrompt?: { kind: 'long_silence'; deadlineMs: number };
  /** 這次錄音若是被安全閥自動結束的，記下原因（靜音太久／達時數上限）。 */
  autoStopReason?: 'hard_duration_cap' | 'long_silence';
  error?: string;
  storageAlert?: RecordingStorageAlert;
  unsaved?: UnsavedRecording;
  /** 結束了，但音檔不在這堂課裡：另存到別處，或使用者選擇不存。 */
  audioOutcome?: 'copied' | 'discarded';
}

export interface StartRecordingOptions {
  /**
   * Override the lecture's scheduled date (used by the "record-for-past-class"
   * flow). Defaults to `new Date()` when omitted.
   */
  scheduledDate?: Date;
}

export interface RecordingSessionService {
  /**
   * Start a new session. Idempotent — multiple parallel `start()` calls for
   * the same `(courseId, lectureId)` resolve to the same session.
   */
  start(
    courseId: string,
    lectureId: string,
    opts?: StartRecordingOptions,
  ): Promise<void>;

  pause(): Promise<void>;

  resume(): Promise<void>;

  /**
   * Run the full 6-step stop pipeline. Resolves when `status === 'stopped'`
   * and `stopPhase === 'done'`. Background tasks (summary / index) tracked
   * via TaskTrackerService may continue running after this resolves.
   */
  stop(): Promise<void>;

  /** 再試一次還沒存好的部分。回傳是不是全部存好了。 */
  retryUnfinished(): Promise<boolean>;

  /** 把還沒存好的音檔另存到使用者選的位置。 */
  copyUnfinishedAudio(destPath: string): Promise<void>;

  /** 不存了；已經在硬碟上的部分不刪。 */
  discardUnfinished(): Promise<void>;

  /** Subscribe to state transitions. Returns an unsubscribe fn. */
  subscribe(cb: (state: RecordingSessionState) => void): () => void;

  /** Read current snapshot (always defined; never null). */
  getState(): RecordingSessionState;

  /**
   * TEST-ONLY — reset to idle state, clear segments, drop subscribers.
   * Production code MUST NOT call this; it bypasses the stop pipeline and
   * will leak any running native recorder handles.
   */
  reset(): void;

  /**
   * App-close path — drain ASR buffers, persist subtitles, mark the lecture
   * as `completed`. Returns `true` if the drain completed successfully.
   * Intended for `beforeunload` / `app.on('before-quit')` hooks where async
   * work must finish synchronously enough to avoid data loss.
   */
  mustFinalizeSync(): Promise<boolean>;
}

/**
 * DOM CustomEvent name dispatched on `window` whenever the recording state
 * crosses a major boundary. Payload is {@link RecordingChangeDetail}.
 *
 * Listeners are non-canonical observers (e.g. menu badges, OS tray icons).
 * The canonical state source is {@link RecordingSessionService.subscribe}.
 */
export const RECORDING_CHANGE_EVENT = 'h18:recording-change';

export interface RecordingChangeDetail {
  kind: 'start' | 'pause' | 'resume' | 'stop';
  lectureId: string;
  courseId: string;
}
