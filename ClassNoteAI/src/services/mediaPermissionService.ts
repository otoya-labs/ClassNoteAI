import { getPlatform } from '../utils/platform';
import { isDevAudioFileSourceEnabled } from './devAudioFileSource';

export type MicrophonePermissionState =
  | 'granted'
  | 'prompt'
  | 'denied'
  | 'unknown'
  | 'unsupported';

export interface MicrophonePermissionSnapshot {
  state: MicrophonePermissionState;
  supported: boolean;
}

// getUserMedia rejects with DOMException, which need not inherit Error
// in every webview.
export function isMediaError(error: unknown): error is Error | DOMException {
  return error instanceof Error || (typeof DOMException !== 'undefined' && error instanceof DOMException);
}

export function microphonePermissionHelp(): string {
  switch (getPlatform()) {
    case 'windows':
      return '麥克風權限被拒絕。請在 Windows 設定搜尋「麥克風隱私權設定」，開啟麥克風存取權，並允許桌面應用程式存取麥克風。';
    case 'macos':
      return '麥克風權限被拒絕。請在 macOS「系統設定 → 隱私權與安全性 → 麥克風」允許 ClassNoteAI 存取，舊版可在「系統偏好設定 → 安全性與隱私權」調整。';
    default:
      return '麥克風權限被拒絕。請在系統的隱私權或音訊設定中允許 ClassNoteAI 存取麥克風。';
  }
}

class MediaPermissionService {
  isMediaDevicesSupported(): boolean {
    return typeof navigator !== 'undefined' && !!navigator.mediaDevices;
  }

  isMicrophoneAccessSupported(): boolean {
    return (
      this.isMediaDevicesSupported() &&
      typeof navigator.mediaDevices.getUserMedia === 'function'
    );
  }

  async getMicrophonePermissionState(): Promise<MicrophonePermissionSnapshot> {
    if (!this.isMicrophoneAccessSupported()) {
      return { state: 'unsupported', supported: false };
    }

    if (!navigator.permissions?.query) {
      return { state: 'unknown', supported: true };
    }

    try {
      const status = await navigator.permissions.query({
        name: 'microphone' as PermissionName,
      });

      if (
        status.state === 'granted' ||
        status.state === 'prompt' ||
        status.state === 'denied'
      ) {
        return { state: status.state, supported: true };
      }
    } catch (error) {
      console.warn(
        '[MediaPermissionService] Failed to query microphone permission state:',
        error,
      );
    }

    return { state: 'unknown', supported: true };
  }

  async requestMicrophoneAccess(
    constraints: MediaTrackConstraints = {},
  ): Promise<MediaStream> {
    if (!this.isMicrophoneAccessSupported()) {
      throw new Error('目前環境不支援麥克風存取 API');
    }

    // 開發用音檔來源啟用時絕不開真的麥克風：回一條無聲的假音訊流。
    if (isDevAudioFileSourceEnabled()) {
      return new AudioContext().createMediaStreamDestination().stream;
    }

    return navigator.mediaDevices.getUserMedia({ audio: constraints });
  }

  stopStream(stream: MediaStream | null | undefined): void {
    stream?.getTracks().forEach((track) => track.stop());
  }

  isRecoverableDeviceSelectionError(error: unknown): boolean {
    return (
      isMediaError(error) &&
      (error.name === 'OverconstrainedError' || error.name === 'NotFoundError')
    );
  }

  normalizeMicrophoneError(error: unknown): Error {
    if (!isMediaError(error)) {
      return new Error('麥克風初始化失敗');
    }

    switch (error.name) {
      case 'NotAllowedError':
      case 'SecurityError':
        return new Error(microphonePermissionHelp());
      case 'NotFoundError':
        return new Error('未找到可用的麥克風設備，請檢查設備連接');
      case 'NotReadableError':
        return new Error('麥克風設備無法訪問，可能被其他應用程式佔用');
      case 'OverconstrainedError':
        return new Error('先前選取的麥克風已不可用，請改用其他裝置或系統預設麥克風');
      case 'AbortError':
        return new Error('麥克風初始化被中斷，請再試一次');
      default:
        return error;
    }
  }
}

export const mediaPermissionService = new MediaPermissionService();
