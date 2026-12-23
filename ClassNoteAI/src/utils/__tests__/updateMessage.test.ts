import { describe, expect, it } from 'vitest';
import { updateFailureMessage } from '../updateMessage';

describe('updateFailureMessage', () => {
    it('blames the network when the link drops in the middle of a download', () => {
        // reqwest reports an interrupted body with these strings.
        for (const reason of ['error decoding response body', 'request or response body error', 'unexpected EOF during chunk']) {
            expect(updateFailureMessage(reason)).toBe('無法連上更新服務，請檢查網路連線後再試。');
        }
    });

    it('keeps the signature and generic messages distinct', () => {
        expect(updateFailureMessage('signature verification failed')).toContain('驗簽失敗');
        expect(updateFailureMessage('something else')).toBe('更新失敗，請稍後重試或前往發行頁下載。');
        expect(updateFailureMessage('something else', 'check')).toBe('無法檢查更新，請稍後再試。');
    });
});
