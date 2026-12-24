/**
 * Streaming ASR pipeline orchestrator for the in-process Nemotron engine.
 *
 * Raw deltas are useful for live UX feedback, but the final/cumulative
 * transcript is the stable source for subtitles and translation.
 */

import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { SentenceAccumulator } from './sentenceAccumulator';
import { findTranscriptBoundary } from './transcriptSegmenter';
import { translationPipeline } from './translationPipeline';
import { subtitleStream } from './subtitleStream';

export interface WordEvent {
  text: string;
  start: number;
  end: number;
  is_final: boolean;
}

interface ParakeetStatus {
  variants?: Array<{
    variant: 'int8' | 'fp32';
    present: boolean;
  }>;
  model_present?: boolean;
  model_loaded: boolean;
  session_active: boolean;
}

interface AsrTextEvent {
  session_id: string;
  delta: string;
  transcript?: string;
  audio_end_sec: number;
}

interface AsrSessionEndedEvent {
  session_id: string;
  transcript: string;
}

const SAMPLE_RATE = 16000;

/**
 * 長時間錄音的保護：辨識引擎每次回報都帶「這個解碼器從頭到現在的全文」。
 * 三小時不暫停就是同一個解碼器，全文會長到十幾萬字、每秒送好幾次，前端
 * 記憶體隨時間平方成長（實測 85 分鐘時網頁程序已多出 300 MB 以上）。
 *
 * 做法和「暫停再續錄」完全一樣：在句子剛好講完的空檔收掉目前的解碼器，
 * 下一塊聲音進來時開新的，時間軸照已錄音訊接續。全文長度因此有上限。
 */
const DECODER_ROLLOVER_CHARS = 6000; // 約 6–7 分鐘的講話
/** 一直等不到句子間的空檔時，超過這個長度就在下一次句子定稿時直接換。 */
const DECODER_ROLLOVER_HARD_CHARS = DECODER_ROLLOVER_CHARS * 2;

/**
 * 等著送進引擎的聲音，一趟最多併幾個樣本（2 秒）。
 *
 * 錄音機每 85 ms 交一小塊，引擎一次只收一趟、要等回覆才送下一趟。電腦忙或視窗
 * 在背景時，一趟來回只要超過 85 ms，引擎閒著字幕也會越積越多，而且追不回來。
 * 併起來送，一趟就能消化一整段積壓；沒有積壓時照樣一塊一塊送，不會變慢。
 * 上限讓字幕與「還有約 N 秒」在消化積壓時仍持續更新，不會被當成引擎卡死。
 */
const MAX_PUSH_SAMPLES = SAMPLE_RATE * 2;

/** 排在佇列尾端、還沒送出、可以再併進聲音的那一趟。 */
interface PendingPush {
  chunks: Int16Array[];
  samples: number;
  sent: Promise<void>;
}

function hasUsableParakeetModel(status: ParakeetStatus): boolean {
  if (status.model_loaded || status.model_present) return true;
  return status.variants?.some((variant) => variant.present) ?? false;
}

export class AsrPipeline {
  // A lecture keeps one subtitle/translation stream. Each uninterrupted
  // stretch of audio gets a fresh decoder, including its own native clock.
  private sessionId: string | null = null;
  private decoderId: string | null = null;
  private decoderOffsetSec = 0;
  private decoderSamples = 0;
  private pending: Promise<void> = Promise.resolve();
  // 已交給管線、但辨識引擎還沒處理完的音訊量。asr_push_audio 會等引擎
  // 解完這一塊才回來，所以兩者的差就是「字幕落後幾秒」。
  private enqueuedSamples = 0;
  private processedSamples = 0;
  private openPush: PendingPush | null = null;
  private fallbackAccumulator = new SentenceAccumulator();
  private startedAt = 0;
  private lastAudioEndSec = 0;
  private committedTranscript = '';
  private finalTailStartSec = 0;
  private previewText = '';
  private rolloverQueued = false;
  private unlistenText: UnlistenFn | null = null;
  private unlistenEnded: UnlistenFn | null = null;

  async start(_language?: string): Promise<void> {
    if (this.sessionId) {
      console.warn('[asrPipeline] start() called twice; ending previous session first');
      await this.stop();
    }

    const status = await invoke<ParakeetStatus>('get_parakeet_status');
    if (!hasUsableParakeetModel(status)) {
      throw new Error(
        'Nemotron model is not available. Please install or load the bundled INT8 model in Settings > Local Transcription.',
      );
    }

    // Phase 7 cp74.2: read user-selected variant from settings (PTranscribe
    // → Parakeet Variant). FP32 is materially better on non-native /
    // accented English but the renderer used to drop the setting on the
    // floor — Rust auto-loaded INT8 regardless. Now we forward.
    let preferredVariant: 'int8' | 'fp32' | undefined;
    try {
      const { storageService } = await import('../storageService');
      const settings = await storageService.getAppSettings();
      preferredVariant = settings?.experimental?.parakeetVariant;
    } catch (err) {
      console.warn('[asrPipeline] could not read parakeet variant pref:', err);
    }

    const sessionId = crypto.randomUUID();
    await invoke('asr_start_session', {
      sessionId,
      preferredVariant: preferredVariant ?? null,
    });
    this.sessionId = sessionId;
    this.decoderId = sessionId;
    this.decoderOffsetSec = 0;
    this.decoderSamples = 0;
    this.enqueuedSamples = 0;
    this.processedSamples = 0;
    this.startedAt = Date.now();
    this.lastAudioEndSec = 0;
    this.committedTranscript = '';
    this.finalTailStartSec = 0;
    this.previewText = '';
    this.rolloverQueued = false;
    this.fallbackAccumulator.reset();
    translationPipeline.reset();

    subtitleStream.emit({
      kind: 'session_started',
      sessionId,
      sampleRate: SAMPLE_RATE,
      language: 'en',
    });

    this.unlistenText = await listen<AsrTextEvent>('asr-text', (event) => {
      this.onText(event.payload);
    });
    this.unlistenEnded = await listen<AsrSessionEndedEvent>('asr-session-ended', (event) => {
      if (event.payload.session_id !== this.decoderId) return;
      console.log('[asrPipeline] engine reported session ended:', event.payload.session_id);
    });

    console.log(`[asrPipeline] session ${this.sessionId} ready (in-process Nemotron)`);
  }

  // Recorder callbacks are fire-and-forget. Queue native calls in capture
  // order so neither pause nor stop can overtake an in-flight audio push.
  private enqueue(operation: () => Promise<void>): Promise<void> {
    // Audio that arrives after this operation must not join a push queued before it.
    this.openPush = null;
    const task = this.pending.then(operation);
    this.pending = task.catch(error => console.warn('[asrPipeline] operation failed:', error));
    return task;
  }

  /** 字幕落後錄音幾秒（辨識引擎還沒消化完的音訊長度）。 */
  getBacklogSec(): number {
    return Math.max(0, this.enqueuedSamples - this.processedSamples) / SAMPLE_RATE;
  }

  pushAudio(pcm: Int16Array): Promise<void> {
    this.enqueuedSamples += pcm.length;
    const open = this.openPush;
    if (open && open.samples + pcm.length <= MAX_PUSH_SAMPLES) {
      open.chunks.push(pcm);
      open.samples += pcm.length;
      return open.sent;
    }
    const push: PendingPush = { chunks: [pcm], samples: pcm.length, sent: Promise.resolve() };
    push.sent = this.enqueue(() => {
      if (this.openPush === push) this.openPush = null;
      return this.sendAudio(push);
    });
    this.openPush = push;
    return push.sent;
  }

  private async sendAudio({ chunks, samples }: PendingPush): Promise<void> {
    if (!this.sessionId || samples === 0) {
      this.processedSamples += samples;
      return;
    }
    try {
      if (!this.decoderId) {
        // Reuse the loaded model. Only open a new decoder on actual
        // resumed audio, never on a paused stop or an empty resume.
        const sessionId = crypto.randomUUID();
        await invoke('asr_start_session', { sessionId, preferredVariant: null });
        this.decoderId = sessionId;
      }
      this.decoderSamples += samples;
      await invoke('asr_push_audio', {
        sessionId: this.decoderId,
        pcm: chunks.flatMap((chunk) => Array.from(chunk)),
      });
    } catch (error) {
      console.warn('[asrPipeline] pushAudio failed:', error);
    } finally {
      this.processedSamples += samples;
    }
  }

  pause(): Promise<void> {
    return this.enqueue(() => this.finishDecoder());
  }

  /** 句子剛定稿時呼叫：全文夠長了就排一次「換解碼器」，排在已送出的聲音之後。 */
  private maybeQueueRollover(): void {
    if (this.rolloverQueued || !this.decoderId) return;
    const length = this.committedTranscript.length;
    const atSentenceGap = this.previewText === '';
    if (
      length < DECODER_ROLLOVER_CHARS ||
      (!atSentenceGap && length < DECODER_ROLLOVER_HARD_CHARS)
    ) {
      return;
    }
    this.rolloverQueued = true;
    void this.enqueue(async () => {
      try {
        await this.finishDecoder();
      } finally {
        this.rolloverQueued = false;
      }
    });
  }

  private async finishDecoder(): Promise<void> {
    if (!this.sessionId || !this.decoderId) return;
    let transcript = '';
    let ended = false;
    try {
      // Keep the text listener attached through native tail events.
      transcript = await invoke<string>('asr_end_session', { sessionId: this.decoderId });
      ended = true;
    } catch (error) {
      console.warn('[asrPipeline] end_session failed (non-fatal):', error);
    }

    const endSec = this.decoderSamples
      ? this.decoderOffsetSec + this.decoderSamples / SAMPLE_RATE
      : this.lastAudioEndSec;
    if (typeof transcript === 'string' && transcript.trim()) {
      this.consumeTranscriptSnapshot(transcript, endSec, true);
    } else if (this.fallbackAccumulator.bufferedWordCount) {
      for (const sent of this.fallbackAccumulator.flush()) {
        this.commitSentence(sent.text, sent.startSec, sent.endSec);
      }
    } else if (this.previewText.trim()) {
      // Even a failed finalization must not drop a visible partial.
      const snapshot = [this.committedTranscript, this.previewText].filter(Boolean).join(' ');
      this.consumeTranscriptSnapshot(snapshot, endSec, true);
    }

    if (ended) {
      this.decoderId = null;
      this.decoderOffsetSec = endSec;
      this.decoderSamples = 0;
      this.committedTranscript = '';
    }
    this.fallbackAccumulator.reset();
    this.previewText = '';
    this.finalTailStartSec = endSec;
    this.lastAudioEndSec = endSec;
    subtitleStream.emit({ kind: 'partial_text', sessionId: this.sessionId, text: '', audioEndSec: endSec });
  }

  stop(): Promise<void> {
    return this.enqueue(async () => {
      if (!this.sessionId) return;
      const id = this.sessionId;
      await this.finishDecoder();
      this.unlistenText?.();
      this.unlistenText = null;
      this.unlistenEnded?.();
      this.unlistenEnded = null;
      this.decoderId = null;
      this.sessionId = null;
      subtitleStream.emit({
        kind: 'session_ended',
        sessionId: id,
        finalWallClockMs: Date.now() - this.startedAt,
      });
    });
  }

  private onText(payload: AsrTextEvent): void {
    if (!this.sessionId || payload.session_id !== this.decoderId) return;
    // Native end_session pads the last partial chunk to 560 ms. Never
    // charge that padding (or time paused) to the saved audio timeline.
    const localEnd = this.decoderSamples
      ? Math.min(this.decoderSamples / SAMPLE_RATE, payload.audio_end_sec)
      : payload.audio_end_sec;
    const audioEndSec = this.decoderOffsetSec + localEnd;
    this.appendPreviewDelta(payload.delta);
    if (payload.transcript && payload.transcript.trim().length > 0) {
      this.consumeTranscriptSnapshot(payload.transcript, audioEndSec, false);
      this.maybeQueueRollover();
    } else {
      this.consumeLegacyDelta({ ...payload, audio_end_sec: audioEndSec });
    }
    this.lastAudioEndSec = audioEndSec;

    subtitleStream.emit({
      kind: 'partial_text',
      sessionId: this.sessionId,
      text: this.previewText,
      audioEndSec,
    });
  }

  private appendPreviewDelta(delta: string): void {
    const text = delta.trim();
    if (!text) return;
    this.previewText = [this.previewText, text].filter(Boolean).join(' ');
  }

  private consumeLegacyDelta(payload: AsrTextEvent): void {
    const tokens = payload.delta.split(/\s+/).filter((t) => t.length > 0);
    if (tokens.length === 0) return;

    const span = Math.max(0, payload.audio_end_sec - this.lastAudioEndSec);
    const perToken = span / tokens.length;

    let cursor = this.lastAudioEndSec;
    for (const text of tokens) {
      const word: WordEvent = {
        text,
        start: cursor,
        end: cursor + perToken,
        is_final: true,
      };
      cursor += perToken;
      const sentences = this.fallbackAccumulator.push(word);
      for (const s of sentences) {
        this.commitSentence(s.text, s.startSec, s.endSec);
        this.previewText = this.fallbackAccumulator.bufferedText;
      }
    }
  }

  private consumeTranscriptSnapshot(
    transcript: string,
    audioEndSec: number,
    forceFlush: boolean,
  ): void {
    if (!this.sessionId) return;

    if (this.committedTranscript && !transcript.startsWith(this.committedTranscript)) {
      const prefix = commonPrefixLength(this.committedTranscript, transcript);
      this.committedTranscript = this.committedTranscript.slice(0, prefix);
    }

    while (true) {
      const tailStart = this.committedTranscript.length;
      const rawTail = transcript.slice(tailStart);
      const leadingWhitespace = rawTail.match(/^\s*/)?.[0].length ?? 0;
      const tail = rawTail.slice(leadingWhitespace);

      if (!tail.trim()) {
        this.previewText = '';
        return;
      }

      const boundary = findTranscriptBoundary(tail, this.finalTailStartSec, audioEndSec, forceFlush);
      if (!boundary) {
        this.previewText = tail.trim();
        return;
      }

      const text = tail.slice(0, boundary.endIndex).trim();
      if (!text) return;

      const absoluteEnd = tailStart + leadingWhitespace + boundary.endIndex;
      this.commitSentence(text, this.finalTailStartSec, boundary.endSec);
      this.committedTranscript = transcript.slice(0, absoluteEnd);
      this.finalTailStartSec = boundary.endSec;
      this.previewText = transcript.slice(absoluteEnd).trim();
    }
  }

  private commitSentence(text: string, startSec: number, endSec: number): void {
    if (!this.sessionId) return;
    const id = crypto.randomUUID();
    subtitleStream.emit({
      kind: 'sentence_committed',
      id,
      sessionId: this.sessionId,
      audioStartSec: startSec,
      audioEndSec: endSec,
      wallClockMs: Date.now() - this.startedAt,
      textEn: text,
      speakerRole: 'unknown',
    });
    translationPipeline.enqueue({
      id,
      sessionId: this.sessionId,
      textEn: text,
      enqueuedAt: Date.now(),
    });
  }
}

export const asrPipeline = new AsrPipeline();

function commonPrefixLength(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a[i] === b[i]) i += 1;
  return i;
}
