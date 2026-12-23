/** Native updater errors may be plain strings, sometimes including private file paths. */
export function updateFailureMessage(reason: unknown, stage: 'check' | 'install' = 'install'): string {
    const message = reason instanceof Error ? reason.message : String(reason);
    if (/signature|minisign|驗簽失敗|簽章驗證失敗/i.test(message)) {
        return '更新檔驗簽失敗，已停止安裝。你可以繼續使用目前版本，稍後再重新檢查更新。';
    }
    // A link that drops mid-download surfaces as a body error, not a request error.
    if (/network|timed? ?out|connect|error sending request|dns error|response body|body error|unexpected eof/i.test(message)) {
        return '無法連上更新服務，請檢查網路連線後再試。';
    }
    if (/^(?:可用版本|目前沒有|正在安裝|更新通道|更新資訊|請先|已取消)/.test(message)) return message;
    return stage === 'check' ? '無法檢查更新，請稍後再試。' : '更新失敗，請稍後重試或前往發行頁下載。';
}
