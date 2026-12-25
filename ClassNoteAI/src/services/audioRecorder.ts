/**
 * 音頻錄製服務
 * 使用 Web Audio API 實現麥克風音頻錄製
 */

import { invoke } from '@tauri-apps/api/core';
import { AudioProcessor } from '../utils/audioProcessor';
import { mediaPermissionService } from './mediaPermissionService';
import { toastService } from './toastService';
import {
  MAX_UNSAVED_MINUTES,
  RecordingStorageError,
  storageProblemOf,
  type StorageProblem,
} from './recordingStorage';
import type { DevAudioFileStream } from './devAudioFileSource';

export interface AudioRecorderConfig {
  sampleRate?: number; // 採樣率，默認 48000（後續會轉換為 16kHz）
  channelCount?: number; // 聲道數，默認 1（Mono）
  deviceId?: string; // 設備 ID，可選
}

export interface AudioChunk {
  data: Int16Array; // 16-bit PCM 數據
  sampleRate: number;
  timestamp: number; // 時間戳（毫秒）
}

export interface AudioInputDeviceInfo {
  deviceId?: string;
  label: string;
  sampleRate?: number;
}

/** 錄音有沒有順利寫進硬碟。 */
export interface PersistenceStatus {
  /** 目前寫不進去的原因；null 代表都寫進去了。 */
  problem: StorageProblem | null;
  /** 已經寫進硬碟的秒數。 */
  diskSec: number;
  /** 只在記憶體、還沒寫進硬碟的秒數。 */
  unsavedSec: number;
  /** 救不回來的秒數；在錄音裡以靜音補位，時間才對得上字幕。 */
  lostSec: number;
}

export type AudioRecorderStatus = 'idle' | 'recording' | 'paused' | 'stopped' | 'error';

/** 系統答應過以後，開麥克風通常不到一秒。 */
const MIC_TIMEOUT_MS = 20_000;
/** 系統還沒問過使用者：授權視窗要留時間讀。 */
const MIC_PROMPT_TIMEOUT_MS = 90_000;
const MIC_TICK_MS = 500;

export const MIC_TIMEOUT_MESSAGE =
  '麥克風沒有回應。請確認麥克風有接好、系統設定允許 ClassNoteAI 使用麥克風，再按一次「開始錄音」；還是不行就關掉 App 重開。';

const isMicrophoneTimeout = (error: unknown): boolean =>
  error instanceof Error && error.message === MIC_TIMEOUT_MESSAGE;

/**
 * getUserMedia 可能永遠不回應，畫面就一直停在「準備錄音中…」。
 *
 * 只在視窗看得到、而且在最前面時計時：授權視窗開著、或視窗被蓋住時（系統
 * 會扣住請求，看得到才回應）都不是故障。逾時後晚到的串流直接關掉。
 */
async function withMicrophoneTimeout(request: Promise<MediaStream>): Promise<MediaStream> {
  const { state } = await mediaPermissionService.getMicrophonePermissionState();
  const limit = state === 'prompt' ? MIC_PROMPT_TIMEOUT_MS : MIC_TIMEOUT_MS;
  let timer: ReturnType<typeof setInterval> | undefined;
  let waited = 0;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setInterval(() => {
      if (document.visibilityState !== 'visible' || !document.hasFocus()) return;
      waited += MIC_TICK_MS;
      if (waited < limit) return;
      void request.then(
        stream => stream.getTracks().forEach(track => track.stop()),
        () => undefined,
      );
      reject(new Error(MIC_TIMEOUT_MESSAGE));
    }, MIC_TICK_MS);
  });
  try {
    return await Promise.race([request, timedOut]);
  } finally {
    clearInterval(timer);
  }
}

export class AudioRecorder {
  private audioContext: AudioContext | null = null;
  private mediaStream: MediaStream | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private processorNode: ScriptProcessorNode | null = null;
  private gainNode: GainNode | null = null;
  private status: AudioRecorderStatus = 'idle';
  private config: Omit<Required<AudioRecorderConfig>, 'deviceId'> & { deviceId?: string };
  private onChunkCallback: ((chunk: AudioChunk) => void) | null = null;
  private onStatusChangeCallback: ((status: AudioRecorderStatus) => void) | null = null;
  private onErrorCallback: ((error: Error) => void) | null = null;
  private startTime: number = 0;
  private _deviceFallbackWarned = false;
  /** 開發用音檔來源（VITE_CNAI_DEV_AUDIO_FILE）；正式版永遠是 null。 */
  private devAudioFile: DevAudioFileStream | null = null;

  // 磁碟持久化時只保留最近 120 秒的 PCM。課堂總時長另計，避免淘汰舊樣本時縮短。
  private recordedChunks: Int16Array[] = [];
  private bufferedSampleCount: number = 0;
  private totalRecordedSamples: number = 0;
  private recordingSampleRate: number = 0;

  // Crash-safe persistence (v0.5.2): while a lecture is being recorded,
  // raw PCM is flushed to {app_data}/audio/in-progress/{lecture_id}.pcm
  // every ~5s via the `append_pcm_chunk` Tauri command. If the app
  // crashes or the window closes before Stop, that file survives and
  // can be wrapped into a WAV on the next launch. Null means
  // persistence is disabled (e.g. during a mic-test / calibration run).
  private persistLectureId: string | null = null;
  private persistPending: Int16Array[] = [];
  private persistWrite: Promise<unknown> | null = null;
  private persistTimer: ReturnType<typeof setInterval> | null = null;
  private persistWriteStartedAt = 0;
  private persistProblem: StorageProblem | null = null;
  private onPersistenceCallback: ((status: PersistenceStatus) => void) | null = null;
  /** Samples already in the file before this session; null if unknown. */
  private persistBase: number | null = null;
  /** Samples this session has put in the file, silence included. */
  private persistedSamples = 0;
  /** Dropped samples that belong right before `persistPending`. */
  private persistGap = 0;
  private persistLostSamples = 0;
  private finalizing: Promise<string> | null = null;
  private finalizedPath: string | null = null;
  private static readonly PERSIST_FLUSH_MS = 5_000;
  /** One IPC call carries at most this much, so retrying a long backlog
   *  does not serialise all of it every five seconds. */
  private static readonly PERSIST_SLICE_SECONDS = 10;
  private static readonly PERSIST_STALL_MS = 10_000;
  private static readonly IN_MEMORY_FALLBACK_SECONDS = 120;

  // 音頻處理器（用於格式轉換）
  private audioProcessor!: AudioProcessor;

  constructor(config: AudioRecorderConfig = {}) {
    this.config = {
      sampleRate: config.sampleRate || 48000,
      channelCount: config.channelCount || 1,
      deviceId: config.deviceId || undefined,
    };

    // 初始化音頻處理器（目標採樣率：16kHz）
    this.audioProcessor = new AudioProcessor(16000);
  }

  setDeviceId(deviceId?: string): void {
    this.config.deviceId = deviceId || '';
  }

  getDeviceId(): string | undefined {
    return this.config.deviceId || undefined;
  }

  /**
   * 初始化音頻上下文
   */
  private async initAudioContext(): Promise<AudioContext> {
    if (this.audioContext && this.audioContext.state !== 'closed') {
      return this.audioContext;
    }

    // 創建 AudioContext，使用配置的採樣率
    this.audioContext = new AudioContext({
      sampleRate: this.config.sampleRate,
      latencyHint: 'interactive', // 低延遲模式
    });

    console.log('[AudioRecorder] AudioContext 初始化成功:', {
      sampleRate: this.audioContext.sampleRate,
      state: this.audioContext.state,
    });

    return this.audioContext;
  }

  /**
   * 請求麥克風權限並獲取音頻流
   */
  private async getMediaStream(): Promise<MediaStream> {
    // 測試建置才有這一段；正式版的 __CNAI_DEV_AUDIO__ 是 false，連同下面的
    // 動態 import 一起被移除，成品裡沒有「讀音檔當麥克風」的路。
    if (typeof __CNAI_DEV_AUDIO__ !== 'undefined' && __CNAI_DEV_AUDIO__) {
      const { openDevAudioFileStream } = await import('./devAudioFileSource');
      this.devAudioFile = await openDevAudioFileStream();
      if (this.devAudioFile) return this.devAudioFile.stream;
    }

    console.log('[AudioRecorder] 請求麥克風權限...');

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('瀏覽器不支持音頻錄製 API (navigator.mediaDevices.getUserMedia)');
    }

    try {
      return await this.requestMediaStream(this.config.deviceId || undefined);
    } catch (error) {
      // 逾時的說明已經寫給使用者看了，不要換成籠統的「初始化失敗」。
      if (isMicrophoneTimeout(error)) throw error;
      console.error('[AudioRecorder] 麥克風權限獲取失敗:', error);

      if (
        this.config.deviceId &&
        mediaPermissionService.isRecoverableDeviceSelectionError(error)
      ) {
        console.warn(
          `[AudioRecorder] Saved device ${this.config.deviceId} is unavailable, retrying with system default microphone.`,
        );
        this.config.deviceId = undefined;

        if (!this._deviceFallbackWarned) {
          this._deviceFallbackWarned = true;
          toastService.warning(
            '原本選擇的麥克風已不可用，已自動切換到系統預設麥克風。',
            undefined,
            {
              navRequest: { kind: 'profile', tab: 'audio' },
              label: '改選麥克風',
            },
          );
        }

        try {
          return await this.requestMediaStream(undefined);
        } catch (fallbackError) {
          console.error(
            '[AudioRecorder] 系統預設麥克風回退失敗:',
            fallbackError,
          );
          if (isMicrophoneTimeout(fallbackError)) throw fallbackError;
          throw mediaPermissionService.normalizeMicrophoneError(fallbackError);
        }
      }

      throw mediaPermissionService.normalizeMicrophoneError(error);
    }
  }

  private async requestMediaStream(deviceId?: string): Promise<MediaStream> {
    const stream = await withMicrophoneTimeout(
      navigator.mediaDevices.getUserMedia({
        audio: this.buildAudioConstraints(deviceId),
      }),
    );

    console.log('[AudioRecorder] 麥克風權限獲取成功');
    this.syncResolvedDeviceId(stream);

    return stream;
  }

  private buildAudioConstraints(
    deviceId?: string,
  ): MediaTrackConstraints {
    return {
      deviceId: deviceId ? { exact: deviceId } : undefined,
      sampleRate: this.config.sampleRate,
      channelCount: this.config.channelCount,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    };
  }

  private syncResolvedDeviceId(stream: MediaStream): void {
    const audioTracks = stream.getAudioTracks();
    if (audioTracks.length === 0) {
      return;
    }

    const track = audioTracks[0];
    const settings = track.getSettings();

    if (typeof settings.deviceId === 'string' && settings.deviceId.length > 0) {
      this.config.deviceId = settings.deviceId;
    }

    console.log('[AudioRecorder] 音頻軌道設置:', {
      deviceId: settings.deviceId,
      sampleRate: settings.sampleRate,
      channelCount: settings.channelCount,
      label: track.label,
    });
  }

  /**
   * 處理音頻數據
   */
  private rememberRecordedChunk(chunk: Int16Array): void {
    this.recordedChunks.push(chunk);
    this.bufferedSampleCount += chunk.length;
    this.totalRecordedSamples += chunk.length;

    if (!this.persistLectureId) {
      return;
    }

    const sampleRate = this.recordingSampleRate || this.config.sampleRate;
    const maxSamples = sampleRate * AudioRecorder.IN_MEMORY_FALLBACK_SECONDS;
    while (this.bufferedSampleCount > maxSamples && this.recordedChunks.length > 1) {
      const removed = this.recordedChunks.shift();
      if (!removed) break;
      this.bufferedSampleCount -= removed.length;
    }
  }

  private handleAudioProcess = (event: AudioProcessingEvent) => {
    if (this.status !== 'recording') {
      return;
    }

    const inputBuffer = event.inputBuffer;
    const inputData = inputBuffer.getChannelData(0); // 獲取第一個聲道（Mono）

    // 轉換為 Float32Array（如果需要的話）
    const floatData = new Float32Array(inputData.length);
    for (let i = 0; i < inputData.length; i++) {
      floatData[i] = inputData[i];
    }

    // 使用音頻處理器轉換為 Whisper 格式（16kHz, 16-bit, Mono）
    const whisperFormatData = this.audioProcessor.convertToWhisperFormat(
      floatData,
      inputBuffer.sampleRate,
      this.config.channelCount
    );

    // 測試用途：保存原始音頻數據（用於 WAV 保存）
    const originalPcmData = new Int16Array(inputData.length);
    for (let i = 0; i < inputData.length; i++) {
      const sample = Math.max(-1, Math.min(1, inputData[i]));
      originalPcmData[i] = sample < 0 ? sample * 0x8000 : sample * 0x7FFF;
    }
    if (this.recordingSampleRate === 0) {
      this.recordingSampleRate = inputBuffer.sampleRate;
    }
    this.rememberRecordedChunk(originalPcmData);
    // Queue a copy for crash-safe disk flush. The queue is drained by
    // the periodic timer; we don't invoke Tauri per chunk because that
    // would bombard the IPC bus every ~20-40ms.
    if (this.persistLectureId) {
      this.persistPending.push(originalPcmData);
    }

    // 計算時間戳
    const timestamp = Date.now() - this.startTime;

    // 創建音頻塊（使用轉換後的格式）
    const chunk: AudioChunk = {
      data: whisperFormatData, // 使用轉換後的 16kHz 數據
      sampleRate: 16000, // Whisper 標準採樣率
      timestamp,
    };

    // 調用回調
    if (this.onChunkCallback) {
      this.onChunkCallback(chunk);
    }
  };

  /**
   * 設置音頻數據回調
   */
  onChunk(callback: (chunk: AudioChunk) => void): void {
    this.onChunkCallback = callback;
  }

  /**
   * Turn on crash-safe PCM persistence for the given lecture.
   *
   * Call this right before `start()`. The recorder will append newly-
   * captured audio to `{app_data}/audio/in-progress/{lectureId}.pcm`
   * every ~5 s so that if the app dies before `stop()` / `finalizeToDisk()`,
   * the partial recording is still on disk and can be recovered on
   * next launch via `find_orphaned_recordings`.
   *
   * `existingSamples` is what `checkRecordingStorage` found on disk for
   * this lecture. Knowing it lets every write say where it belongs.
   *
   * Safe to call while already recording — the timer is idempotent.
   */
  public enablePersistence(lectureId: string, existingSamples: number | null = null): void {
    this.persistLectureId = lectureId;
    this.persistPending = [];
    this.persistProblem = null;
    this.persistBase = existingSamples;
    this.persistedSamples = 0;
    this.persistGap = 0;
    this.persistLostSamples = 0;
    this.finalizedPath = null;
    if (this.persistTimer) return;
    this.persistTimer = setInterval(() => this.persistTick(), AudioRecorder.PERSIST_FLUSH_MS);
  }

  /** 寫不進硬碟、狀況更新、恢復寫入時通知。 */
  onPersistenceChange(callback: (status: PersistenceStatus) => void): void {
    this.onPersistenceCallback = callback;
  }

  getPersistenceStatus(): PersistenceStatus {
    const rate = this.persistRate();
    return {
      problem: this.persistProblem,
      diskSec: this.persistedSamples / rate,
      unsavedSec: this.pendingSamples() / rate,
      lostSec: this.persistLostSamples / rate,
    };
  }

  private persistRate(): number {
    return this.recordingSampleRate || this.config.sampleRate;
  }

  private pendingSamples(): number {
    return this.persistPending.reduce((n, c) => n + c.length, 0);
  }

  private reportPersistence(problem: StorageProblem | null): void {
    // Nothing to say while everything keeps working.
    if (!problem && !this.persistProblem) return;
    this.persistProblem = problem;
    this.onPersistenceCallback?.(this.getPersistenceStatus());
  }

  private persistTick(): void {
    this.trimPending();
    if (!this.persistWrite) {
      void this.flushPersistPending();
    } else if (Date.now() - this.persistWriteStartedAt >= AudioRecorder.PERSIST_STALL_MS) {
      // A disk that hangs never rejects the write, so nobody would be told.
      this.reportPersistence('stalled');
    }
  }

  /** Keep memory bounded: beyond the limit the oldest unsaved audio goes. */
  private trimPending(): void {
    const max = this.persistRate() * 60 * MAX_UNSAVED_MINUTES;
    let total = this.pendingSamples();
    while (total > max && this.persistPending.length > 1) {
      const dropped = this.persistPending.shift()!.length;
      total -= dropped;
      this.persistGap += dropped;
      this.persistLostSamples += dropped;
    }
  }

  /** Stop periodic persistence without finalizing. Keeps the .pcm
   *  on disk — use `finalizeToDisk` to wrap & move, or
   *  `discard_orphaned_recording` to throw away. */
  public disablePersistence(): void {
    if (this.persistTimer) {
      clearInterval(this.persistTimer);
      this.persistTimer = null;
    }
    this.persistLectureId = null;
    this.persistPending = [];
  }

  /** Drain the pending queue to disk immediately. Invoked by the timer
   *  and by finalize / stop.
   *
   *  A failed write keeps its samples and is tried again on the next tick
   *  for as long as the recording runs, so a disk that comes back is simply
   *  written to again. `trimPending` keeps the queue bounded meanwhile. */
  private async flushPersistPending(): Promise<void> {
    const lectureId = this.persistLectureId;
    if (!lectureId) return;
    // A timer may already have emptied persistPending into an IPC call.
    // Wait for that write before sending the tail or wrapping the PCM.
    while (this.persistWrite) await this.persistWrite;
    while (this.persistLectureId === lectureId && this.persistPending.length) {
      const write = this.appendSlice(lectureId);
      this.persistWrite = write;
      this.persistWriteStartedAt = Date.now();
      try {
        if (!await write) return;
      } finally {
        this.persistWrite = null;
      }
    }
  }

  /** Write the oldest slice of the queue. Resolves to whether it worked. */
  private async appendSlice(lectureId: string): Promise<boolean> {
    const rate = this.persistRate();
    const { data, gap } = this.takeSlice();
    try {
      const result = await invoke<{ filled_samples?: number } | null>('append_pcm_chunk', {
        lectureId,
        data: Array.from(data),
        sampleRate: rate,
        channels: 1,
        startSample: this.persistBase === null
          ? undefined
          : this.persistBase + this.persistedSamples + gap,
      });
      if (this.persistLectureId !== lectureId) return false;
      this.persistedSamples += gap + data.length;
      // More silence than we asked for: the file itself lost its content,
      // e.g. it was on a disk that was swapped.
      this.persistLostSamples += Math.max(0, (result?.filled_samples ?? gap) - gap);
      if (!this.persistPending.length) this.reportPersistence(null);
      return true;
    } catch (err) {
      if (this.persistLectureId !== lectureId) return false;
      console.warn('[AudioRecorder] persist flush failed, will retry:', err);
      if (this.persistGap > 0) {
        // The queue overflowed during this write. The slice is older than
        // what was dropped, so it goes too.
        this.persistGap += gap + data.length;
        this.persistLostSamples += data.length;
      } else {
        this.persistGap = gap;
        this.persistPending.unshift(data);
      }
      this.reportPersistence(storageProblemOf(err));
      return false;
    }
  }

  private takeSlice(): { data: Int16Array; gap: number } {
    const max = this.persistRate() * AudioRecorder.PERSIST_SLICE_SECONDS;
    let count = 0;
    let total = 0;
    while (count < this.persistPending.length && total < max) {
      total += this.persistPending[count++].length;
    }
    const data = new Int16Array(total);
    let offset = 0;
    for (const c of this.persistPending.splice(0, count)) {
      data.set(c, offset);
      offset += c.length;
    }
    const gap = this.persistGap;
    this.persistGap = 0;
    return { data, gap };
  }

  /**
   * Final-flush any pending samples, then wrap the on-disk `.pcm` into
   * a WAV at the provided absolute path. Returns the final path on
   * success, or null if no persistence was active. Callers should
   * prefer this over `getWavData()` + `write_binary_file` when
   * persistence is on — it avoids holding the entire 90-minute buffer
   * in JS memory on the way out.
   */
  public async finalizeToDisk(finalPath: string): Promise<string | null> {
    // An earlier call may have finished after its caller stopped waiting.
    if (!this.persistLectureId) return this.finalizedPath;
    this.finalizing ??= this.finalize(this.persistLectureId, finalPath).finally(() => {
      this.finalizing = null;
    });
    return this.finalizing;
  }

  private async finalize(lectureId: string, finalPath: string): Promise<string> {
    if (this.persistTimer) {
      clearInterval(this.persistTimer);
      this.persistTimer = null;
    }
    await this.flushPersistPending();
    if (this.persistLectureId !== lectureId || this.persistPending.length) {
      throw new RecordingStorageError('錄音尚未完整寫入磁碟。', this.persistProblem ?? 'other');
    }
    try {
      await invoke('finalize_recording', { lectureId, finalPath });
      if (this.persistLectureId === lectureId) {
        this.disablePersistence();
        this.finalizedPath = finalPath;
      }
      return finalPath;
    } catch (err) {
      console.error('[AudioRecorder] finalize_recording failed:', err);
      throw err;
    }
  }

  /**
   * Save the whole recording to a place the user picked: the part already
   * on disk plus the part still in memory. Nothing is removed here, so a
   * failed copy costs nothing. Returns the seconds the copy is missing,
   * which is more than 0 when the recording folder cannot even be read.
   */
  public async copyTo(destPath: string): Promise<number> {
    const lectureId = this.persistLectureId;
    if (!lectureId) throw new Error('沒有還沒存好的錄音。');
    if (this.persistWrite) {
      throw new RecordingStorageError('a write to the recording folder is still pending', 'stalled');
    }
    const rate = this.persistRate();
    const expected = (this.persistBase ?? 0) + this.persistedSamples;
    const onDisk = await invoke<number>('begin_recording_copy', {
      lectureId, destPath, diskSamples: expected, sampleRate: rate,
    });
    const max = rate * AudioRecorder.PERSIST_SLICE_SECONDS;
    let leadingSilence = this.persistGap;
    let slice: number[] = [];
    const send = async () => {
      if (!slice.length) return;
      await invoke('append_recording_copy', { leadingSilence, data: slice });
      leadingSilence = 0;
      slice = [];
    };
    for (const chunk of [...this.persistPending]) {
      for (const sample of chunk) slice.push(sample);
      if (slice.length >= max) await send();
    }
    await send();
    await invoke('finish_recording_copy');
    return Math.max(0, expected - onDisk) / rate;
  }

  /**
   * Best-effort safety flush for "risky" moments such as page hide,
   * pause, or before-unload. Returns true when persistence is active
   * and the recorder attempted to drain its pending PCM queue.
   */
  public async flushPersistenceNow(): Promise<boolean> {
    if (!this.persistLectureId) return false;
    await this.flushPersistPending();
    return true;
  }

  /**
   * 設置狀態變化回調
   */
  onStatusChange(callback: (status: AudioRecorderStatus) => void): void {
    this.onStatusChangeCallback = callback;
  }

  /**
   * 設置錯誤回調
   */
  onError(callback: (error: Error) => void): void {
    this.onErrorCallback = callback;
  }

  /**
   * 在 start() 之前先打開麥克風。
   *
   * 視窗被蓋住或在背景時，WebKit 會扣住 getUserMedia，等看得到才回應。
   * 所以要在按下「開始錄音」、視窗還在前面的當下就開，不能等辨識引擎
   * 載入完才開：那段時間使用者可能已經切去看投影片，畫面就一直停在
   * 「準備錄音中…」，一個字都沒錄。
   */
  async openStream(): Promise<void> {
    if (this.status === 'recording' || this.mediaStream) return;
    // 音檔來源一打開就開始播，提早開會漏掉開頭；它也沒有「被扣住」的問題。
    if (typeof __CNAI_DEV_AUDIO__ !== 'undefined' && __CNAI_DEV_AUDIO__) return;
    this.mediaStream = await this.getMediaStream();
  }

  /**
   * 更新狀態並觸發回調
   */
  private setStatus(status: AudioRecorderStatus): void {
    if (this.status === status) {
      return;
    }

    this.status = status;
    console.log('[AudioRecorder] 狀態變化:', status);

    if (this.onStatusChangeCallback) {
      this.onStatusChangeCallback(status);
    }
  }

  /**
   * 開始錄製
   */
  async start(): Promise<void> {
    if (this.status === 'recording') {
      console.warn('[AudioRecorder] 已經在錄製中');
      return;
    }

    try {
      // 初始化音頻上下文
      const audioContext = await this.initAudioContext();

      // 如果上下文被暫停，恢復它
      if (audioContext.state === 'suspended') {
        await audioContext.resume();
        console.log('[AudioRecorder] AudioContext 已恢復');
      }

      // 先開好的麥克風在等辨識引擎時可能已經斷線；用下去只會錄到靜音。
      // 不在這裡重開：視窗要是已經被蓋住，重開會一直等不到回應。
      if (this.mediaStream?.getAudioTracks().some(track => track.readyState === 'ended')) {
        throw new Error('麥克風在準備錄音時中斷了，請確認麥克風後再按一次開始錄音。');
      }

      // 獲取音頻流（openStream() 開好的就直接用）
      this.mediaStream ??= await this.getMediaStream();

      // 創建音頻源節點
      this.sourceNode = audioContext.createMediaStreamSource(this.mediaStream);

      // 創建音頻處理節點
      // bufferSize: 4096 是一個較大的緩衝區，可以減少處理頻率
      // inputChannels: 1 (Mono)
      // outputChannels: 1 (需要至少一個輸出通道才能連接到 destination)
      this.processorNode = audioContext.createScriptProcessor(4096, 1, 1);
      this.processorNode.onaudioprocess = this.handleAudioProcess;

      // 創建一個 GainNode 用於靜音輸出（我們不需要聽到錄製的聲音）
      this.gainNode = audioContext.createGain();
      this.gainNode.gain.value = 0; // 設置增益為 0，靜音輸出

      // 連接節點
      this.sourceNode.connect(this.processorNode);
      this.processorNode.connect(this.gainNode);
      this.gainNode.connect(audioContext.destination); // 連接到 destination 以激活處理

      // 記錄開始時間
      this.startTime = Date.now();

      // 重置錄製數據
      this.recordedChunks = [];
      this.bufferedSampleCount = 0;
      this.totalRecordedSamples = 0;
      this.recordingSampleRate = 0;

      // 更新狀態
      this.setStatus('recording');

      console.log('[AudioRecorder] 錄製開始');
    } catch (error) {
      console.error('[AudioRecorder] 錄製啟動失敗:', error);
      this.setStatus('error');

      if (this.onErrorCallback && error instanceof Error) {
        this.onErrorCallback(error);
      } else if (this.onErrorCallback) {
        this.onErrorCallback(new Error('未知錯誤'));
      }

      // 清理資源
      await this.cleanup();
      throw error;
    }
  }

  /**
   * 暫停錄製
   */
  pause(): void {
    if (this.status !== 'recording') {
      console.warn('[AudioRecorder] 當前狀態不允許暫停:', this.status);
      return;
    }

    if (this.audioContext && this.audioContext.state === 'running') {
      this.audioContext.suspend();
      console.log('[AudioRecorder] AudioContext 已暫停');
    }

    this.setStatus('paused');
    console.log('[AudioRecorder] 錄製已暫停');
  }

  /**
   * 恢復錄製
   */
  async resume(): Promise<void> {
    if (this.status !== 'paused') {
      console.warn('[AudioRecorder] 當前狀態不允許恢復:', this.status);
      return;
    }

    if (this.audioContext && this.audioContext.state === 'suspended') {
      this.reconnectSource();
      await this.audioContext.resume();
      console.log('[AudioRecorder] AudioContext 已恢復');
    }

    this.setStatus('recording');
    console.log('[AudioRecorder] 錄製已恢復');
  }

  /**
   * 續錄前換一個新的來源節點，接同一支麥克風。
   *
   * 暫停時 WebKit 還會替舊節點留住約 1.3 秒的聲音。比這更短的暫停，舊節點會先
   * 播暫停期間的聲音，再用快 5% 的速度追上現在；新節點從現在開始。
   */
  private reconnectSource(): void {
    if (!this.audioContext || !this.mediaStream || !this.processorNode) return;
    try {
      const source = this.audioContext.createMediaStreamSource(this.mediaStream);
      source.connect(this.processorNode);
      this.sourceNode?.disconnect();
      this.sourceNode = source;
    } catch (error) {
      // 沒有新節點就沿用舊的：聲音會快一小段，但不會斷。
      console.warn('[AudioRecorder] 無法重接麥克風來源，沿用原本的:', error);
    }
  }

  /**
   * 停止錄製
   */
  async stop(): Promise<void> {
    if (this.status === 'idle' || this.status === 'stopped') {
      // openStream() 開了麥克風、start() 卻沒跑到：一樣要收掉。
      if (this.mediaStream) await this.cleanup();
      else console.warn('[AudioRecorder] 當前狀態不允許停止:', this.status);
      return;
    }

    await this.cleanup();
    this.setStatus('stopped');
    console.log('[AudioRecorder] 錄製已停止');
  }

  /**
   * 清理資源
   */
  private async cleanup(): Promise<void> {
    // 斷開音頻節點
    if (this.gainNode) {
      this.gainNode.disconnect();
      this.gainNode = null;
    }

    if (this.processorNode) {
      this.processorNode.disconnect();
      this.processorNode.onaudioprocess = null;
      this.processorNode = null;
    }

    if (this.sourceNode) {
      this.sourceNode.disconnect();
      this.sourceNode = null;
    }

    // 停止音頻軌道
    if (this.mediaStream) {
      this.mediaStream.getTracks().forEach(track => {
        track.stop();
        console.log('[AudioRecorder] 音頻軌道已停止:', track.label);
      });
      this.mediaStream = null;
    }

    this.devAudioFile?.stop();
    this.devAudioFile = null;

    // 關閉 AudioContext（可選，保留以便後續使用）
    // 如果完全不需要了，可以關閉
    // if (this.audioContext && this.audioContext.state !== 'closed') {
    //   await this.audioContext.close();
    //   this.audioContext = null;
    // }
  }

  /**
   * 獲取當前狀態
   */
  getStatus(): AudioRecorderStatus {
    return this.status;
  }

  /**
   * 獲取當前音頻上下文
   */
  getAudioContext(): AudioContext | null {
    return this.audioContext;
  }

  /**
   * 更新配置
   */
  updateConfig(config: Partial<AudioRecorderConfig>): void {
    if (this.status === 'recording') {
      console.warn('[AudioRecorder] 錄製中無法更新配置');
      return;
    }

    this.config = {
      ...this.config,
      ...config,
    };

    console.log('[AudioRecorder] 配置已更新:', this.config);
  }

  /**
   * 獲取錄製的 WAV 數據
   */
  async getWavData(): Promise<ArrayBuffer> {
    if (this.recordedChunks.length === 0) {
      throw new Error('沒有錄製的音頻數據');
    }

    // 合併所有音頻塊
    const totalLength = this.bufferedSampleCount;
    const mergedData = new Int16Array(totalLength);
    let offset = 0;
    for (const chunk of this.recordedChunks) {
      mergedData.set(chunk, offset);
      offset += chunk.length;
    }

    // 創建 WAV 文件
    const sampleRate = this.recordingSampleRate || this.config.sampleRate;
    const numChannels = 1; // Mono
    const bitsPerSample = 16;
    const byteRate = sampleRate * numChannels * (bitsPerSample / 8);
    const blockAlign = numChannels * (bitsPerSample / 8);
    const dataSize = mergedData.length * 2; // 每個樣本 2 字節

    // WAV 文件頭
    const wavHeader = new ArrayBuffer(44);
    const view = new DataView(wavHeader);

    // RIFF 頭
    const writeString = (offset: number, string: string) => {
      for (let i = 0; i < string.length; i++) {
        view.setUint8(offset + i, string.charCodeAt(i));
      }
    };

    writeString(0, 'RIFF');
    view.setUint32(4, 36 + dataSize, true); // 文件大小 - 8
    writeString(8, 'WAVE');
    writeString(12, 'fmt ');
    view.setUint32(16, 16, true); // fmt chunk 大小
    view.setUint16(20, 1, true); // 音頻格式 (1 = PCM)
    view.setUint16(22, numChannels, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, byteRate, true);
    view.setUint16(32, blockAlign, true);
    view.setUint16(34, bitsPerSample, true);
    writeString(36, 'data');
    view.setUint32(40, dataSize, true);

    // 將 Int16Array 轉換為 ArrayBuffer
    const pcmBuffer = mergedData.buffer.slice(
      mergedData.byteOffset,
      mergedData.byteOffset + mergedData.byteLength
    );

    // 合併 WAV 頭和 PCM 數據
    const tmp = new Uint8Array(wavHeader.byteLength + pcmBuffer.byteLength);
    tmp.set(new Uint8Array(wavHeader), 0);
    tmp.set(new Uint8Array(pcmBuffer), wavHeader.byteLength);

    return tmp.buffer;
  }

  /**
   * 測試用途：將錄製的音頻保存為 WAV 文件
   */
  async saveAsWAV(filename: string = `recording-${Date.now()}.wav`): Promise<void> {
    const wavBuffer = await this.getWavData();
    const wavFile = new Blob([wavBuffer], { type: 'audio/wav' });

    // 創建下載鏈接
    const url = URL.createObjectURL(wavFile);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);

    const sampleRate = this.recordingSampleRate || this.config.sampleRate;
    console.log('[AudioRecorder] 音頻已保存:', filename, {
      duration: (wavBuffer.byteLength / 2 / sampleRate).toFixed(2) + 's',
      sampleRate,
      size: (wavFile.size / 1024).toFixed(2) + 'KB',
    });
  }

  /**
   * duration 是整堂課的錄音秒數，chunks 是記憶體中保留的音訊區塊數。
   */
  getRecordingInfo(): { duration: number; sampleRate: number; chunks: number } | null {
    if (this.totalRecordedSamples === 0) {
      return null;
    }

    const sampleRate = this.recordingSampleRate || this.config.sampleRate;
    const duration = this.totalRecordedSamples / sampleRate;

    return {
      duration,
      sampleRate,
      chunks: this.recordedChunks.length,
    };
  }

  getInputDeviceInfo(): AudioInputDeviceInfo | null {
    const track = this.mediaStream?.getAudioTracks?.()[0];
    if (!track) return null;
    const settings = track.getSettings?.() ?? {};
    return {
      deviceId: settings.deviceId,
      label: track.label || '未知輸入裝置',
      sampleRate: settings.sampleRate,
    };
  }

  /**
   * 銷毀實例
   */
  async destroy(): Promise<void> {
    await this.stop();

    if (this.audioContext && this.audioContext.state !== 'closed') {
      await this.audioContext.close();
      this.audioContext = null;
    }

    this.onChunkCallback = null;
    this.onStatusChangeCallback = null;
    this.onErrorCallback = null;
    this.onPersistenceCallback = null;
    this.recordedChunks = [];
    this.bufferedSampleCount = 0;
    this.totalRecordedSamples = 0;
    this.recordingSampleRate = 0;

    console.log('[AudioRecorder] 實例已銷毀');
  }
}
