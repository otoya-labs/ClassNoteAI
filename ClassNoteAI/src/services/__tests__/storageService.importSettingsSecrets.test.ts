/**
 * #167 — importing a backup must not put the Google Translation API key
 * back into the `app_settings` row as plain text.
 *
 * `importData` used to write every settings value straight to the row,
 * bypassing the split that `saveAppSettings` does. A backup made by an
 * older build (key inside `app_settings`) therefore re-created the
 * plaintext copy.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { storageService } from '../storageService';
import type { AppSettings } from '../../types';

const FAKE = 'test-key-not-real-123';
const SECRET_KEY = 'settings.default_user.translation.google_api_key';

function installBackend(opts: { row?: string | null; vault?: Record<string, string>; failPut?: boolean } = {}) {
    const state = {
        /** Make every `get_setting` from now on fail (database busy / locked). */
        failGet: false,
        row: opts.row ?? null as string | null,
        other: new Map<string, string>(),
        vault: new Map(Object.entries(opts.vault ?? {})),
        failPut: opts.failPut ?? false,
    };
    // An install that already stored something carries the in-use marker.
    if (state.vault.size > 0) localStorage.setItem('classnote-credential-store-in-use', '1');
    vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
        const a = (args ?? {}) as Record<string, unknown>;
        if (cmd === 'get_setting') {
            if (state.failGet) throw new Error('database is locked');
            return a.key === 'app_settings' ? state.row : state.other.get(a.key as string) ?? null;
        }
        if (cmd === 'save_setting') {
            if (a.key === 'app_settings') state.row = a.value as string;
            else state.other.set(a.key as string, a.value as string);
            return null;
        }
        if (cmd === 'secure_store_load') return Object.fromEntries(state.vault);
        if (cmd === 'secure_store_put') {
            if (state.failPut) throw new Error('keyring unavailable');
            for (const [k, v] of Object.entries(a.entries as Record<string, string>)) state.vault.set(k, v);
            return null;
        }
        if (cmd === 'secure_store_remove') {
            for (const k of a.keys as string[]) state.vault.delete(k);
            return null;
        }
        return null;
    });
    return state;
}

const settingsRow = (key: string | undefined, extra: Record<string, unknown> = {}): string =>
    JSON.stringify({ translation: { provider: 'google', google_api_key: key }, ...extra } as unknown as AppSettings);

const backup = (settings: Record<string, string>): string => JSON.stringify({ lectures: [], settings });

describe('importData · Google API key in an imported app_settings', () => {
    beforeEach(() => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    it('moves the key from an old backup into the credential store, not the settings row', async () => {
        const state = installBackend();

        const result = await storageService.importData(backup({ app_settings: settingsRow(FAKE) }));

        expect(result.errors).toEqual([]);
        expect(state.vault.get(SECRET_KEY)).toBe(FAKE);
        expect(state.row).not.toBeNull();
        expect(state.row).not.toContain(FAKE);
        expect(state.row).not.toContain('google_api_key');
        // The rest of the settings came through, and the key is usable.
        const loaded = await storageService.getAppSettings();
        expect(loaded?.translation?.provider).toBe('google');
        expect(loaded?.translation?.google_api_key).toBe(FAKE);
    });

    it('does not write the imported key as plain text when the credential store is unavailable', async () => {
        const state = installBackend({ failPut: true });

        await storageService.importData(backup({ app_settings: settingsRow(FAKE) }));

        expect(state.row).not.toBeNull();
        expect(state.row).not.toContain(FAKE);
    });

    // Review round 8: the key only lives until the app closes, yet the
    // import reported no problem at all.
    it('reports it when the imported key could not be stored durably', async () => {
        installBackend({ failPut: true });

        const result = await storageService.importData(backup({ app_settings: settingsRow(FAKE) }));

        expect(result.errors).toHaveLength(1);
        expect(result.errors[0]).toContain('Google 翻譯 API 金鑰');
        expect(result.errors[0]).toContain('重新輸入');
        expect(result.errors[0]).not.toContain(FAKE);
    });

    it('reports nothing when the imported key was stored', async () => {
        installBackend();
        const result = await storageService.importData(backup({ app_settings: settingsRow(FAKE) }));
        expect(result.errors).toEqual([]);
    });

    // Review round 8: a backup without a key overwrote the row — and with
    // it a not-yet-migrated plaintext key that existed nowhere else.
    describe('a backup without a key, while the settings row still holds an old plaintext key', () => {
        const keylessBackup = () => backup({ app_settings: settingsRow(undefined, { theme: 'dark' }) });

        it('keeps the key in the row when the credential store cannot take it (the only copy)', async () => {
            const state = installBackend({ row: settingsRow(FAKE, { theme: 'light' }), failPut: true });

            const result = await storageService.importData(keylessBackup());

            expect(result.errors).toEqual([]);
            const row = JSON.parse(state.row!);
            expect(row.translation.google_api_key).toBe(FAKE); // survived
            expect(row.theme).toBe('dark'); // and the backup was applied
            expect((await storageService.getAppSettings())?.translation?.google_api_key).toBe(FAKE);
        });

        it('moves the key to the credential store when that works, then writes the row without it', async () => {
            const state = installBackend({ row: settingsRow(FAKE, { theme: 'light' }) });

            const result = await storageService.importData(keylessBackup());

            expect(result.errors).toEqual([]);
            expect(state.vault.get(SECRET_KEY)).toBe(FAKE);
            expect(state.row).not.toContain(FAKE);
            expect(JSON.parse(state.row!).theme).toBe('dark');
            expect((await storageService.getAppSettings())?.translation?.google_api_key).toBe(FAKE);
        });

        it('does not rewrite the row when it cannot be read, and says so', async () => {
            const original = settingsRow(FAKE, { theme: 'light' });
            const state = installBackend({ row: original });
            state.failGet = true;

            const result = await storageService.importData(keylessBackup());

            expect(state.row).toBe(original);
            expect(result.errors).toHaveLength(1);
            expect(result.errors[0]).toContain('app_settings');
        });
    });

    it('a backup without a key leaves the key already in the credential store alone', async () => {
        const state = installBackend({ vault: { [SECRET_KEY]: FAKE } });
        const { initKeyStore } = await import('../llm/keyStore');
        await initKeyStore();

        await storageService.importData(backup({ app_settings: settingsRow(undefined, { theme: 'dark' }) }));

        expect(state.vault.get(SECRET_KEY)).toBe(FAKE);
        expect(JSON.parse(state.row!).theme).toBe('dark');
        expect((await storageService.getAppSettings())?.translation?.google_api_key).toBe(FAKE);
    });

    it('other settings and an unparseable app_settings are still imported as they are', async () => {
        const state = installBackend();

        const result = await storageService.importData(backup({ app_settings: 'not json', some_flag: 'on' }));

        expect(result.errors).toEqual([]);
        expect(state.row).toBe('not json');
        expect(state.other.get('some_flag')).toBe('on');
    });
});
