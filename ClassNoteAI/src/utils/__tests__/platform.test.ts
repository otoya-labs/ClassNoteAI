import { afterEach, describe, expect, it, vi } from 'vitest';
import { getPlatform, isMac } from '../platform';

describe('desktop platform detection', () => {
    afterEach(() => vi.unstubAllGlobals());

    it.each([
        [{ userAgentData: { platform: 'Windows' }, platform: 'MacIntel' }, 'windows'],
        [{ platform: 'Win32', userAgent: 'Mac OS X' }, 'windows'],
        [{ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }, 'windows'],
        [{ platform: 'MacIntel' }, 'macos'],
        [{ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' }, 'macos'],
        [{ platform: 'Linux x86_64' }, 'linux'],
        [{ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)' }, 'unknown'],
        [{}, 'unknown'],
        [undefined, 'unknown'],
    ] as const)('reads %j as %s', (identity, platform) => {
        vi.stubGlobal('navigator', identity);
        expect(getPlatform()).toBe(platform);
        expect(isMac()).toBe(platform === 'macos');
    });
});
