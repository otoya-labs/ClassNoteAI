/**
 * 「這堂課的錄音存在別的地方」的標記，內容是使用者選的檔案位置。
 *
 * 音檔另存成功後，錄音資料夾裡可能還留著開頭一小段。沒有這個標記，下次
 * 打開 App 會把那一段接回課堂，看起來像整堂課只錄到那麼多；從那一段重新
 * 產生字幕，還會蓋掉完整的字幕。留在資料夾裡的那段不會刪。
 *
 * 放在 localStorage，不放資料庫的設定：設定會跟著備份匯出，檔案位置不該外流。
 */

const key = (lectureId: string) => `cnai:audio-saved-elsewhere:${lectureId}`;

export function markSavedElsewhere(lectureId: string, path: string): void {
    try {
        localStorage.setItem(key(lectureId), path);
    } catch (err) {
        console.warn('[savedCopyFlag] could not remember where the audio went', err);
    }
}

export function savedElsewhere(lectureId: string): string | null {
    try {
        return localStorage.getItem(key(lectureId));
    } catch {
        return null;
    }
}
