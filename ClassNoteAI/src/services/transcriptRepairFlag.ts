/**
 * 「這堂課結束錄音時字幕沒有轉完」的標記。
 *
 * 結束流程放棄等待時寫下，回放頁看到就提示可以補上字幕；補完後清掉。
 * 單獨放一個沒有任何相依的小檔，錄音服務和回放頁都能直接用。
 */

const key = (lectureId: string) => `cnai:transcript-incomplete:${lectureId}`;

export function markTranscriptIncomplete(lectureId: string): void {
    try {
        localStorage.setItem(key(lectureId), '1');
    } catch {
        /* 存不了就只少一個提示，不影響錄音 */
    }
}

export function isTranscriptMarkedIncomplete(lectureId: string): boolean {
    try {
        return localStorage.getItem(key(lectureId)) === '1';
    } catch {
        return false;
    }
}

export function clearTranscriptIncomplete(lectureId: string): void {
    try {
        localStorage.removeItem(key(lectureId));
    } catch {
        /* ignore */
    }
}
