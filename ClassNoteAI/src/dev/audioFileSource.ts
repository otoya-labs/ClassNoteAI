/**
 * 開發用：用音檔當錄音來源（不碰實體麥克風）
 *
 * 只在 `vite dev` 且啟動時設了 `VITE_CNAI_DEV_AUDIO_FILE=/絕對路徑/檔.wav`
 * 才會被 main.tsx 動態載入；正式版建置（import.meta.env.DEV === false）
 * 整個模組不會進 bundle。
 *
 * 做法：把 navigator.mediaDevices.getUserMedia 換成「回傳一條由音檔
 * 播出來的 MediaStream」。App 內所有要麥克風的地方（錄音、設定精靈的
 * 權限檢查、裝置測試）都走這條假串流，所以實體麥克風完全不會被打開，
 * macOS 也不會跳麥克風權限視窗。音檔只進 Web Audio 圖，不接喇叭。
 *
 * 音檔由 vite dev server 的 `/__cnai_dev_audio`（見 vite.config.ts）提供。
 * 用法見 docs 或 reports/demo-path-audio-source.md。
 */

const AUDIO_ENDPOINT = '/__cnai_dev_audio';
const LOG_ENDPOINT = '/__cnai_dev_audio_log';
export const DEV_AUDIO_DEVICE_ID = 'cnai-dev-audio-file';

interface DevAudioState {
  file: string;
  loop: boolean;
  installed: boolean;
  /** getUserMedia 被呼叫並成功回傳假串流的次數 */
  streamsOpened: number;
  /** 目前還在播的假串流數 */
  streamsActive: number;
  /** 解碼後的音檔長度（秒），還沒解碼是 null */
  durationSec: number | null;
  lastError: string | null;
}

declare global {
  interface Window {
    __CNAI_DEV_AUDIO__?: DevAudioState;
  }
}

/** 把事件回報給 vite dev server，會印在啟動 vite 的終端機／日誌，方便確認錄音真的走音檔。 */
function report(event: string, detail: Record<string, unknown> = {}): void {
  void fetch(LOG_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ event, ...detail }),
  }).catch(() => undefined);
}

let sharedContext: AudioContext | null = null;
let decodedBuffer: Promise<AudioBuffer> | null = null;

function getContext(): AudioContext {
  if (!sharedContext || sharedContext.state === 'closed') {
    sharedContext = new AudioContext();
  }
  return sharedContext;
}

function loadBuffer(state: DevAudioState): Promise<AudioBuffer> {
  if (!decodedBuffer) {
    decodedBuffer = (async () => {
      const response = await fetch(AUDIO_ENDPOINT);
      if (!response.ok) {
        throw new Error(
          `讀不到開發用音檔（${response.status}）：${await response.text()}`,
        );
      }
      const bytes = await response.arrayBuffer();
      const buffer = await getContext().decodeAudioData(bytes);
      state.durationSec = buffer.duration;
      return buffer;
    })().catch((error) => {
      decodedBuffer = null;
      state.lastError = error instanceof Error ? error.message : String(error);
      report('error', { message: state.lastError });
      throw error;
    });
  }
  return decodedBuffer;
}

async function openFileStream(state: DevAudioState): Promise<MediaStream> {
  const context = getContext();
  const buffer = await loadBuffer(state);
  if (context.state === 'suspended') {
    await context.resume();
  }

  // 每次要串流都從音檔開頭播，錄到的內容才可重現。
  const source = context.createBufferSource();
  source.buffer = buffer;
  source.loop = state.loop;
  const destination = context.createMediaStreamDestination();
  source.connect(destination);
  source.start();

  state.streamsOpened += 1;
  state.streamsActive += 1;
  report('stream-opened', {
    streamsOpened: state.streamsOpened,
    streamsActive: state.streamsActive,
    durationSec: Math.round(buffer.duration),
    contextState: context.state,
  });

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    state.streamsActive -= 1;
    report('stream-stopped', { streamsActive: state.streamsActive });
    try {
      source.stop();
    } catch {
      /* 已經停了 */
    }
    source.disconnect();
  };

  for (const track of destination.stream.getAudioTracks()) {
    const originalStop = track.stop.bind(track);
    track.stop = () => {
      originalStop();
      release();
    };
  }

  return destination.stream;
}

export function installDevAudioFileSource(file: string, loop: boolean): void {
  if (!navigator.mediaDevices) {
    console.warn('[DevAudioFileSource] navigator.mediaDevices 不存在，無法安裝');
    return;
  }

  const state: DevAudioState = {
    file,
    loop,
    installed: true,
    streamsOpened: 0,
    streamsActive: 0,
    durationSec: null,
    lastError: null,
  };
  window.__CNAI_DEV_AUDIO__ = state;

  // 換在 MediaDevices.prototype 上，不是換 navigator.mediaDevices 這個物件：
  // WKWebView 會回收並重建 navigator.mediaDevices 的 JS 包裝物件，掛在
  // 物件上的替身會悄悄消失，結果又去要真的麥克風（實測遇過）。
  const proto = MediaDevices.prototype;
  const originalGetUserMedia = proto.getUserMedia;
  const label = `開發用音檔來源（${file.split(/[\\/]/).pop() ?? file}）`;

  proto.getUserMedia = async function (
    this: MediaDevices,
    constraints?: MediaStreamConstraints,
  ) {
    if (!constraints?.audio || constraints.video) {
      // App 只要音訊；其他要求照原樣交回瀏覽器。
      if (!originalGetUserMedia) {
        throw new DOMException('getUserMedia unavailable', 'NotSupportedError');
      }
      return originalGetUserMedia.call(this, constraints);
    }
    return openFileStream(state);
  };

  proto.enumerateDevices = async () => [
    {
      deviceId: DEV_AUDIO_DEVICE_ID,
      groupId: DEV_AUDIO_DEVICE_ID,
      kind: 'audioinput',
      label,
      toJSON() {
        return { deviceId: this.deviceId, groupId: this.groupId, kind: this.kind, label: this.label };
      },
    } as MediaDeviceInfo,
  ];

  report('installed', { file, loop });
  console.warn(
    `[DevAudioFileSource] 已啟用：錄音來源改為音檔 ${file}（loop=${loop}），實體麥克風不會被打開`,
  );
}
