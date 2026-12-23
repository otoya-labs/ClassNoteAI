/**
 * 錄音安全閥：使用者忘記按停止時，不讓錄音無限錄下去。
 *
 *   - 很久沒人聲（預設 30 分鐘）→ 跳出「要結束嗎？」並倒數；沒回應就
 *     自動結束並儲存。按「繼續錄音」會重新計時。
 *   - 超過時數上限（預設 4 小時，可在設定調整）→ 直接結束並儲存，
 *     到上限前會先提醒一次。
 *
 * 時間一律算「實際錄到的時間」：暫停期間不計入上限，也不算靜音。
 *
 * 判斷邏輯是純函式 `deriveRecordingSafetyDecision`，計時器只負責餵時間，
 * 這樣不用真的等 30 分鐘也測得到。由 recordingSessionService 接線。
 */

import { subtitleStream, type SubtitleEvent } from './streaming/subtitleStream';

export type RecordingSafetyStopReason = 'hard_duration_cap' | 'long_silence';

export const DEFAULT_MAX_RECORDING_HOURS = 4;
/** 設定頁提供的上限選項。最長 8 小時：48 kHz 單聲道 WAV 單檔上限約 12.4 小時。 */
export const MAX_RECORDING_HOUR_OPTIONS = [1, 2, 3, 4, 6, 8] as const;

export function resolveMaxRecordingHours(value: unknown): number {
  return typeof value === 'number' &&
    (MAX_RECORDING_HOUR_OPTIONS as readonly number[]).includes(value)
    ? value
    : DEFAULT_MAX_RECORDING_HOURS;
}

export interface RecordingSafetyConfig {
  hardMaxMs: number;
  /** 到上限前多久提醒一次。 */
  hardMaxWarnBeforeMs: number;
  longSilenceMs: number;
  silenceGraceMs: number;
  checkIntervalMs: number;
  backpressureQueueDepth: number;
  backpressureOldestAgeMs: number;
  backpressureNotifyEveryMs: number;
}

export interface RecordingSafetyState {
  startedAtMs: number;
  lastSpeechAtMs: number;
  silenceGraceUntilMs: number | null;
  stopRequested: boolean;
  hardCapWarned?: boolean;
}

export interface RecordingSafetyDecision {
  warnLongSilence: boolean;
  warnHardCapSoon?: boolean;
  stopReason: RecordingSafetyStopReason | null;
  nextState: RecordingSafetyState;
}

const DEFAULT_CONFIG: RecordingSafetyConfig = {
  hardMaxMs: DEFAULT_MAX_RECORDING_HOURS * 60 * 60 * 1000,
  hardMaxWarnBeforeMs: 10 * 60 * 1000,
  longSilenceMs: 30 * 60 * 1000,
  silenceGraceMs: 60 * 1000,
  checkIntervalMs: 1000,
  backpressureQueueDepth: 12,
  backpressureOldestAgeMs: 60 * 1000,
  backpressureNotifyEveryMs: 60 * 1000,
};

export function deriveRecordingSafetyDecision(
  state: RecordingSafetyState,
  nowMs: number,
  config: Pick<RecordingSafetyConfig, 'hardMaxMs' | 'longSilenceMs' | 'silenceGraceMs'> &
    Partial<Pick<RecordingSafetyConfig, 'hardMaxWarnBeforeMs'>>,
): RecordingSafetyDecision {
  if (state.stopRequested) {
    return { warnLongSilence: false, stopReason: null, nextState: state };
  }

  const recordedMs = nowMs - state.startedAtMs;
  if (recordedMs >= config.hardMaxMs) {
    return {
      warnLongSilence: false,
      stopReason: 'hard_duration_cap',
      nextState: { ...state, stopRequested: true },
    };
  }

  const warnBefore = config.hardMaxWarnBeforeMs ?? 0;
  const warnHardCapSoon =
    warnBefore > 0 && !state.hardCapWarned && recordedMs >= config.hardMaxMs - warnBefore;
  const base: RecordingSafetyState = warnHardCapSoon ? { ...state, hardCapWarned: true } : state;

  const silenceMs = nowMs - base.lastSpeechAtMs;
  if (silenceMs < config.longSilenceMs) {
    return {
      warnLongSilence: false,
      warnHardCapSoon,
      stopReason: null,
      nextState: { ...base, silenceGraceUntilMs: null },
    };
  }

  if (base.silenceGraceUntilMs === null) {
    return {
      warnLongSilence: true,
      warnHardCapSoon,
      stopReason: null,
      nextState: { ...base, silenceGraceUntilMs: nowMs + config.silenceGraceMs },
    };
  }

  if (nowMs >= base.silenceGraceUntilMs) {
    return {
      warnLongSilence: false,
      warnHardCapSoon,
      stopReason: 'long_silence',
      nextState: { ...base, stopRequested: true },
    };
  }

  return { warnLongSilence: false, warnHardCapSoon, stopReason: null, nextState: base };
}

export interface RecordingSafetyStartOptions {
  config?: Partial<RecordingSafetyConfig>;
  onStop: (reason: RecordingSafetyStopReason) => void;
  /** 靜音太久：畫面該跳出詢問，`deadlineMs` 是自動結束的時間點。 */
  onLongSilenceWarning?: (deadlineMs: number) => void;
  /** 詢問該收起來了（又有人聲、使用者按繼續、或錄音結束）。 */
  onLongSilenceCleared?: () => void;
  onHardCapSoon?: (remainingMs: number) => void;
  onBackpressure?: (status: { queueDepth: number; oldestAgeMs: number }) => void;
}

class RecordingSessionSafetyService {
  private config: RecordingSafetyConfig = DEFAULT_CONFIG;
  private state: RecordingSafetyState | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private unsubscribe: (() => void) | null = null;
  private options: RecordingSafetyStartOptions | null = null;
  private lastBackpressureNoticeAt = 0;
  private pausedAtMs: number | null = null;

  start(options: RecordingSafetyStartOptions): void {
    this.stop();
    this.config = { ...DEFAULT_CONFIG, ...options.config };
    const now = Date.now();
    this.state = {
      startedAtMs: now,
      lastSpeechAtMs: now,
      silenceGraceUntilMs: null,
      stopRequested: false,
      hardCapWarned: false,
    };
    this.options = options;
    this.lastBackpressureNoticeAt = 0;
    this.pausedAtMs = null;
    this.unsubscribe = subtitleStream.subscribe((event) => this.onSubtitleEvent(event));
    this.timer = setInterval(() => this.check(), this.config.checkIntervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
    const hadPrompt = this.state?.silenceGraceUntilMs != null;
    const options = this.options;
    this.state = null;
    this.options = null;
    this.pausedAtMs = null;
    if (hadPrompt) options?.onLongSilenceCleared?.();
  }

  /** 暫停錄音：停止計時，並收起可能開著的靜音詢問。 */
  pause(): void {
    if (!this.state || this.pausedAtMs !== null) return;
    this.pausedAtMs = Date.now();
    this.clearSilencePrompt();
  }

  /** 繼續錄音：暫停的那段時間不算進上限，也不算靜音。 */
  resume(): void {
    if (!this.state || this.pausedAtMs === null) return;
    const now = Date.now();
    const pausedMs = now - this.pausedAtMs;
    this.pausedAtMs = null;
    this.state = {
      ...this.state,
      startedAtMs: this.state.startedAtMs + pausedMs,
      lastSpeechAtMs: now,
      silenceGraceUntilMs: null,
    };
  }

  /** 使用者在靜音詢問上按了「繼續錄音」：重新開始算 30 分鐘。 */
  keepRecording(): void {
    this.markSpeechActivity();
  }

  private onSubtitleEvent(event: SubtitleEvent): void {
    if (!this.state) return;
    if (event.kind === 'partial_text' && event.text.trim()) {
      this.markSpeechActivity();
      return;
    }
    if (event.kind === 'sentence_committed') {
      this.markSpeechActivity();
      return;
    }
    if (event.kind === 'pipeline_status') {
      this.maybeNotifyBackpressure(event);
    }
  }

  private markSpeechActivity(): void {
    if (!this.state || this.state.stopRequested) return;
    this.state = { ...this.state, lastSpeechAtMs: Date.now() };
    this.clearSilencePrompt();
  }

  private clearSilencePrompt(): void {
    if (!this.state || this.state.silenceGraceUntilMs === null) return;
    this.state = { ...this.state, silenceGraceUntilMs: null };
    this.options?.onLongSilenceCleared?.();
  }

  private maybeNotifyBackpressure(event: Extract<SubtitleEvent, { kind: 'pipeline_status' }>): void {
    const overloaded =
      event.translationQueueDepth >= this.config.backpressureQueueDepth ||
      event.oldestTranslationAgeMs >= this.config.backpressureOldestAgeMs;
    if (!overloaded || !this.options?.onBackpressure) return;

    const now = Date.now();
    if (now - this.lastBackpressureNoticeAt < this.config.backpressureNotifyEveryMs) {
      return;
    }
    this.lastBackpressureNoticeAt = now;
    this.options.onBackpressure({
      queueDepth: event.translationQueueDepth,
      oldestAgeMs: event.oldestTranslationAgeMs,
    });
  }

  private check(): void {
    if (!this.state || this.pausedAtMs !== null) return;
    const now = Date.now();
    const decision = deriveRecordingSafetyDecision(this.state, now, this.config);
    this.state = decision.nextState;
    const options = this.options;
    if (decision.warnHardCapSoon) {
      options?.onHardCapSoon?.(Math.max(0, this.config.hardMaxMs - (now - this.state.startedAtMs)));
    }
    if (decision.warnLongSilence && this.state.silenceGraceUntilMs !== null) {
      options?.onLongSilenceWarning?.(this.state.silenceGraceUntilMs);
    }
    if (decision.stopReason) {
      options?.onStop?.(decision.stopReason);
    }
  }
}

export const recordingSessionSafetyService = new RecordingSessionSafetyService();
