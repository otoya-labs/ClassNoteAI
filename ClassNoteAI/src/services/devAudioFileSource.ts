/**
 * 開發用：把音檔當成麥克風來源。
 *
 * 只有在建置時設了 `VITE_CNAI_DEV_AUDIO_FILE` 才會啟用；正式版的建置流程
 * 不設這個變數，所以預設關閉，錄音一律走真的麥克風。
 *
 * 變數值是「App 音訊資料夾（get_audio_dir）底下的相對路徑」，例如
 * `dev-source/lecture.wav`。放在那裡是因為 asset 協定只開放該資料夾。
 *
 * 做法：<audio> 以實際速度播放 → 接到 MediaStreamDestination → 交出一條
 * MediaStream，錄音流程其餘部分（ScriptProcessor、重取樣、落盤、ASR）
 * 完全不變。聲音不會從喇叭出來，因為 <audio> 一旦接進 Web Audio 圖就不再
 * 直接輸出，而這張圖沒有接到 destination。
 *
 * 暫停錄音時音檔會繼續往前播，和真實上課一樣（老師不會等你）。
 */

import { convertFileSrc, invoke } from '@tauri-apps/api/core';

const DEV_AUDIO_FILE: string = (import.meta.env.VITE_CNAI_DEV_AUDIO_FILE ?? '').trim();

export interface DevAudioFileStream {
  stream: MediaStream;
  stop: () => void;
}

export function isDevAudioFileSourceEnabled(): boolean {
  return DEV_AUDIO_FILE.length > 0;
}

export async function openDevAudioFileStream(): Promise<DevAudioFileStream | null> {
  if (!isDevAudioFileSourceEnabled()) return null;
  if (DEV_AUDIO_FILE.split(/[\\/]/).includes('..')) {
    throw new Error('VITE_CNAI_DEV_AUDIO_FILE 不能含 ..');
  }

  const audioDir = await invoke<string>('get_audio_dir');
  const sep = audioDir.includes('\\') ? '\\' : '/';
  const path = `${audioDir}${sep}${DEV_AUDIO_FILE}`;

  const element = new Audio();
  element.crossOrigin = 'anonymous';
  element.preload = 'auto';
  element.src = convertFileSrc(path);

  const context = new AudioContext();
  const source = context.createMediaElementSource(element);
  const destination = context.createMediaStreamDestination();
  source.connect(destination);

  const stop = () => {
    element.pause();
    element.removeAttribute('src');
    element.load();
    source.disconnect();
    void context.close().catch(() => undefined);
  };

  try {
    if (context.state === 'suspended') await context.resume();
    await element.play();
  } catch (error) {
    stop();
    throw new Error(
      `開發用音檔來源無法播放（${path}）：${error instanceof Error ? error.message : String(error)}`,
    );
  }

  console.warn(`[devAudioFileSource] 錄音來源是音檔，不是麥克風：${path}`);
  return { stream: destination.stream, stop };
}
