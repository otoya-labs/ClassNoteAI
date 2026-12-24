/**
 * 錄音寫不進硬碟時：判斷原因，並寫成使用者看得懂、做得到的說明。
 *
 * 原因標籤由 Rust 的 src-tauri/src/recording/storage_check.rs 給，
 * 寫在錯誤訊息最前面，例如 `[disk_full] …`。
 */

import { invoke } from '@tauri-apps/api/core';

export type StorageProblem = 'disk_full' | 'read_only' | 'missing' | 'stalled' | 'other';

/** 寫不進硬碟時，聲音最多先在記憶體留多久。48 kHz 約 165 MB。 */
export const MAX_UNSAVED_MINUTES = 30;

const CHECK_TIMEOUT_MS = 15_000;

const ADVICE: Record<StorageProblem, { what: string; fix: string }> = {
  disk_full: {
    what: '硬碟空間不夠',
    fix: '請刪掉不用的檔案並清空垃圾桶，騰出空間。',
  },
  read_only: {
    what: '錄音資料夾不能寫入',
    fix: '請確認磁碟不是唯讀，而且這台電腦的帳號可以寫入錄音資料夾。',
  },
  missing: {
    what: '找不到錄音資料夾',
    fix: '如果錄音資料夾在外接碟上，請重新接好。',
  },
  stalled: {
    what: '硬碟一直沒有回應',
    fix: '如果錄音資料夾在外接碟或網路磁碟上，請確認連線正常。',
  },
  other: {
    what: '錄音寫不進硬碟',
    fix: '請確認硬碟有空間、可以寫入。',
  },
};

export class RecordingStorageError extends Error {
  constructor(message: string, readonly problem: StorageProblem) {
    super(message);
    this.name = 'RecordingStorageError';
  }
}

export function storageProblemOf(error: unknown): StorageProblem {
  if (error instanceof RecordingStorageError) return error.problem;
  const text = error instanceof Error ? error.message : String(error);
  const tag = /\[(disk_full|read_only|missing)\]/.exec(text)?.[1];
  return (tag as StorageProblem | undefined) ?? 'other';
}

export const storageAdvice = (problem: StorageProblem) => ADVICE[problem];

export function formatSpan(seconds: number): string {
  const total = Math.max(1, Math.round(seconds));
  const m = Math.floor(total / 60);
  const s = total % 60;
  if (m === 0) return `${s} 秒`;
  return s === 0 ? `${m} 分鐘` : `${m} 分 ${s} 秒`;
}

/**
 * 開始錄音前先試寫。寫不進去就丟出可以直接給使用者看的說明。
 * 回傳這堂課之前已經留在硬碟上的樣本數（通常是 0）。
 */
export async function checkRecordingStorage(lectureId: string): Promise<number | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const existing = await Promise.race([
      invoke<number | null>('check_recording_storage', { lectureId }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new RecordingStorageError('storage check timed out', 'stalled')),
          CHECK_TIMEOUT_MS,
        );
      }),
    ]);
    return typeof existing === 'number' ? existing : null;
  } catch (error) {
    console.error('[recordingStorage] 錄音資料夾試寫失敗:', error);
    const problem = storageProblemOf(error);
    const { what, fix } = ADVICE[problem];
    throw new RecordingStorageError(`${what}，所以沒有開始錄音。${fix}處理好再試一次。`, problem);
  } finally {
    clearTimeout(timer);
  }
}
