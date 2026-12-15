/** Host platform as reported by the desktop webview. Unknown hosts get neutral copy. */
export type Platform = 'windows' | 'macos' | 'linux' | 'unknown';

export function getPlatform(): Platform {
    if (typeof navigator === 'undefined') return 'unknown';
    const hints = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData;
    for (const value of [hints?.platform, navigator.platform, navigator.userAgent]) {
        if (!value) continue;
        if (/\b(?:Android|iPhone|iPod|iPad)\b/i.test(value)) return 'unknown';
        if (/\b(?:Win(?:32|64|dows)|WinNT)\b/i.test(value)) return 'windows';
        if (/\b(?:MacIntel|Macintosh|MacPPC|macOS|Mac OS X|Darwin)\b/i.test(value)) return 'macos';
        if (/\bLinux\b/i.test(value)) return 'linux';
    }
    return 'unknown';
}

export function isMac(): boolean {
    return getPlatform() === 'macos';
}
