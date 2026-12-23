/**
 * 開發用：把音檔當成麥克風來源。
 *
 * 只有在建置時設了 `VITE_CNAI_DEV_AUDIO_FILE` 才會啟用；正式版的建置流程
 * 不設這個變數，所以預設關閉，錄音一律走真的麥克風。
 *
 * 變數值是「App 音訊資料夾（get_audio_dir）底下的相對路徑」，例如
 * `dev-source/lecture.wav`。只吃 16-bit PCM 的 WAV。
 *
 * 做法：分段讀檔（一次約 10 秒）→ 轉成 AudioBuffer → 依序排進一個只接到
 * MediaStreamDestination 的 Web Audio 圖 → 交出 MediaStream。錄音流程其餘
 * 部分（ScriptProcessor、重取樣、落盤、ASR）完全不變。
 *
 * 不會出聲：整條路沒有 <audio> 元素，圖也沒有接到 context.destination，
 * 聲音在結構上到不了喇叭。
 *
 * 不吃記憶體：三小時的檔也只會同時握有幾十秒的樣本。
 *
 * 照實際速度播，播一次、播完就是靜音。暫停錄音時來源繼續往前走，和真實
 * 上課一樣（老師不會等你）。
 */

import { invoke } from '@tauri-apps/api/core';

const DEV_AUDIO_FILE: string = (import.meta.env.VITE_CNAI_DEV_AUDIO_FILE ?? '').trim();

/** 每次讀幾秒。 */
const CHUNK_SECONDS = 10;
/** 至少預排多少秒；背景視窗的計時器會被放慢，留足餘裕。 */
const LOOKAHEAD_SECONDS = 40;
const PUMP_INTERVAL_MS = 2_000;

export interface DevAudioFileStream {
  stream: MediaStream;
  stop: () => void;
}

export interface WavFormat {
  sampleRate: number;
  channels: number;
  dataOffset: number;
  dataBytes: number;
}

export function isDevAudioFileSourceEnabled(): boolean {
  return DEV_AUDIO_FILE.length > 0;
}

/** 讀 WAV 檔頭，找出 PCM 資料的位置。只接受 16-bit PCM。 */
export function parseWavHeader(head: Uint8Array, fileBytes: number): WavFormat {
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const tag = (offset: number) =>
    String.fromCharCode(head[offset], head[offset + 1], head[offset + 2], head[offset + 3]);
  if (head.byteLength < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') {
    throw new Error('開發用音檔不是 WAV');
  }

  let sampleRate = 0;
  let channels = 0;
  let offset = 12;
  while (offset + 8 <= head.byteLength) {
    const id = tag(offset);
    const size = view.getUint32(offset + 4, true);
    if (id === 'fmt ') {
      if (offset + 24 > head.byteLength) break;
      const format = view.getUint16(offset + 8, true);
      channels = view.getUint16(offset + 10, true);
      sampleRate = view.getUint32(offset + 12, true);
      const bits = view.getUint16(offset + 22, true);
      // 1 = PCM；0xFFFE = extensible（ffmpeg 有時會寫），內容一樣是 PCM。
      if ((format !== 1 && format !== 0xfffe) || bits !== 16) {
        throw new Error('開發用音檔必須是 16-bit PCM 的 WAV');
      }
    } else if (id === 'data') {
      if (!sampleRate || !channels) break;
      const dataOffset = offset + 8;
      const available = Math.max(0, fileBytes - dataOffset);
      // 串流寫出的 WAV 可能把長度寫成 0 或 0xFFFFFFFF，以檔案實際大小為準。
      const dataBytes = size === 0 || size > available ? available : size;
      const frameBytes = channels * 2;
      return { sampleRate, channels, dataOffset, dataBytes: dataBytes - (dataBytes % frameBytes) };
    }
    offset += 8 + size + (size % 2);
  }
  throw new Error('開發用音檔的 WAV 檔頭讀不懂');
}

/** 16-bit PCM（可多聲道）→ 單聲道浮點樣本。 */
export function pcm16ToMonoFloat(bytes: Uint8Array, channels: number): Float32Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const frames = Math.floor(bytes.byteLength / (channels * 2));
  const out = new Float32Array(frames);
  for (let frame = 0; frame < frames; frame += 1) {
    let sum = 0;
    for (let ch = 0; ch < channels; ch += 1) {
      sum += view.getInt16((frame * channels + ch) * 2, true);
    }
    out[frame] = sum / channels / 32768;
  }
  return out;
}

export async function openDevAudioFileStream(): Promise<DevAudioFileStream | null> {
  if (!isDevAudioFileSourceEnabled()) return null;
  if (DEV_AUDIO_FILE.split(/[\\/]/).includes('..')) {
    throw new Error('VITE_CNAI_DEV_AUDIO_FILE 不能含 ..');
  }

  const audioDir = await invoke<string>('get_audio_dir');
  const sep = audioDir.includes('\\') ? '\\' : '/';
  const path = `${audioDir}${sep}${DEV_AUDIO_FILE}`;

  const { open, SeekMode } = await import('@tauri-apps/plugin-fs');
  let file: Awaited<ReturnType<typeof open>>;
  try {
    file = await open(path, { read: true });
  } catch (error) {
    throw new Error(
      `開發用音檔來源打不開（${path}）：${error instanceof Error ? error.message : String(error)}`,
    );
  }

  let stopped = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  const context = new AudioContext();
  const destination = context.createMediaStreamDestination();

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timer) clearInterval(timer);
    void file.close().catch(() => undefined);
    void context.close().catch(() => undefined);
  };

  try {
    const fileBytes = (await file.stat()).size;
    const head = new Uint8Array(Math.min(4096, fileBytes));
    await file.read(head);
    const format = parseWavHeader(head, fileBytes);
    const frameBytes = format.channels * 2;
    const chunkBytes = format.sampleRate * CHUNK_SECONDS * frameBytes;

    let fileOffset = format.dataOffset;
    const dataEnd = format.dataOffset + format.dataBytes;
    let nextStartTime = 0;
    let pumping = false;

    const pump = async (): Promise<void> => {
      if (pumping || stopped) return;
      pumping = true;
      try {
        while (
          !stopped &&
          fileOffset < dataEnd &&
          nextStartTime - context.currentTime < LOOKAHEAD_SECONDS
        ) {
          const want = Math.min(chunkBytes, dataEnd - fileOffset);
          const bytes = new Uint8Array(want);
          await file.seek(fileOffset, SeekMode.Start);
          let got = 0;
          while (got < want) {
            const n = await file.read(bytes.subarray(got));
            if (!n) break;
            got += n;
          }
          if (stopped) return;
          if (got < frameBytes) {
            fileOffset = dataEnd;
            break;
          }
          fileOffset += got;

          const samples = pcm16ToMonoFloat(bytes.subarray(0, got - (got % frameBytes)), format.channels);
          const buffer = context.createBuffer(1, samples.length, format.sampleRate);
          buffer.getChannelData(0).set(samples);
          const node = context.createBufferSource();
          node.buffer = buffer;
          node.connect(destination);
          node.onended = () => node.disconnect();
          // 排程落後（例如視窗被系統暫停過）就從現在接上，不重疊也不倒退。
          const startAt = Math.max(nextStartTime, context.currentTime + 0.05);
          node.start(startAt);
          nextStartTime = startAt + buffer.duration;
        }
      } catch (error) {
        console.error('[devAudioFileSource] 讀取音檔失敗，之後會是靜音：', error);
        fileOffset = dataEnd;
      } finally {
        pumping = false;
      }
    };

    if (context.state === 'suspended') await context.resume();
    await pump();
    timer = setInterval(() => void pump(), PUMP_INTERVAL_MS);

    console.warn(
      `[devAudioFileSource] 錄音來源是音檔，不是麥克風：${path}` +
        `（${Math.round(format.dataBytes / frameBytes / format.sampleRate)} 秒）`,
    );
  } catch (error) {
    stop();
    throw error;
  }

  return { stream: destination.stream, stop };
}
