/**
 * #167 — a backup file must never contain the Google Translation API key,
 * even when an older build left it in the settings row and the credential
 * store cannot take it yet. Uses a fake backend and a fake key.
 */
import { describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { storageService } from '../storageService';

const FAKE = 'test-key-not-real-456';

function installRows(rows: Record<string, string>): void {
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
        if (cmd === 'get_all_settings') return Object.entries(rows).map(([key, value]) => ({ key, value }));
        if (cmd.startsWith('secure_store_')) throw new Error('keyring unavailable');
        if (cmd.startsWith('list_')) return [];
        return null;
    });
}

describe('exportAllData · secrets', () => {
    it('leaves out a key an older build stored in the settings row, and keeps the rest', async () => {
        installRows({
            app_settings: JSON.stringify({ theme: 'dark', translation: { provider: 'google', google_api_key: FAKE } }),
            other: 'kept',
        });

        const json = await storageService.exportAllData();

        expect(json).not.toContain(FAKE);
        const { settings } = JSON.parse(json);
        expect(JSON.parse(settings.app_settings)).toEqual({ theme: 'dark', translation: { provider: 'google' } });
        expect(settings.other).toBe('kept');
    });

    it('leaves out a settings row it cannot parse', async () => {
        installRows({ app_settings: `{"google_api_key":"${FAKE}"`, other: 'kept' });

        const json = await storageService.exportAllData();

        expect(json).not.toContain(FAKE);
        expect(JSON.parse(json).settings).toEqual({ other: 'kept' });
    });
});
