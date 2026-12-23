/**
 * #167 — the Google Translation API key is a credential: it belongs in
 * the OS credential store, not in the `app_settings` row in SQLite.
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
        vault: new Map(Object.entries(opts.vault ?? {})),
        failPut: opts.failPut ?? false,
    };
    vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
        const a = (args ?? {}) as Record<string, unknown>;
        if (cmd === 'get_setting') {
            if (state.failGet) throw new Error('database is locked');
            return a.key === 'app_settings' ? state.row : null;
        }
        if (cmd === 'save_setting') {
            if (a.key === 'app_settings') state.row = a.value as string;
            return null;
        }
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

const withKey = (key: string | undefined): AppSettings => ({
    translation: { provider: 'google', google_api_key: key },
} as AppSettings);

describe('app settings · Google API key', () => {
    beforeEach(() => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
    });

    it('saves the key to the credential store and keeps it out of the settings row', async () => {
        const state = installBackend();
        await storageService.saveAppSettings(withKey(FAKE));

        expect(state.vault.get(SECRET_KEY)).toBe(FAKE);
        expect(state.row).not.toBeNull();
        expect(state.row).not.toContain(FAKE);
        expect(state.row).not.toContain('google_api_key');

        const loaded = await storageService.getAppSettings();
        expect(loaded?.translation?.google_api_key).toBe(FAKE);
        expect(loaded?.translation?.provider).toBe('google');
    });

    it('moves a key left in the settings row by an older build, without losing it', async () => {
        const state = installBackend({ row: JSON.stringify(withKey(FAKE)) });

        const loaded = await storageService.getAppSettings();

        expect(loaded?.translation?.google_api_key).toBe(FAKE);
        expect(state.vault.get(SECRET_KEY)).toBe(FAKE);
        expect(state.row).not.toContain(FAKE);
        // …and it is still there on the next read.
        expect((await storageService.getAppSettings())?.translation?.google_api_key).toBe(FAKE);
    });

    it('leaves the old row untouched when the credential store is unavailable', async () => {
        const original = JSON.stringify(withKey(FAKE));
        const state = installBackend({ row: original, failPut: true });

        const loaded = await storageService.getAppSettings();
        expect(loaded?.translation?.google_api_key).toBe(FAKE);
        expect(state.row).toBe(original);

        // Re-saving the same settings must not drop the only copy.
        await storageService.saveAppSettings(loaded!);
        expect(state.row).toContain(FAKE);
    });

    // Review round 2: the old row held the key with stray whitespace; the
    // "same key as before?" check compared trimmed against untrimmed.
    it('keeps an old key that was stored with surrounding whitespace when the credential store is unavailable', async () => {
        const state = installBackend({ row: JSON.stringify(withKey(`  ${FAKE} `)), failPut: true });

        const loaded = await storageService.getAppSettings();
        await storageService.saveAppSettings({
            ...loaded!,
            translation: { ...loaded!.translation, provider: 'local' },
        } as AppSettings);

        expect(state.row).toContain(FAKE); // the only persisted copy survives
        expect(JSON.parse(state.row!).translation.provider).toBe('local'); // and the edit is saved
    });

    // Review round 2: could not store the key AND could not read the old row
    // → we cannot know whether the row holds the only copy → leave it alone.
    it('does not rewrite the settings row when neither the credential store nor the old row can be read', async () => {
        const original = JSON.stringify(withKey(FAKE));
        const state = installBackend({ row: original, failPut: true });
        const loaded = await storageService.getAppSettings();

        state.failGet = true;
        await expect(storageService.saveAppSettings(loaded!)).rejects.toThrow();
        expect(state.row).toBe(original);
    });

    it('never writes a NEW key as plain text when the credential store is unavailable', async () => {
        const state = installBackend({ failPut: true });
        await storageService.saveAppSettings(withKey(FAKE));
        expect(state.row).not.toContain(FAKE);
        // Still usable for this session.
        expect((await storageService.getAppSettings())?.translation?.google_api_key).toBe(FAKE);
    });

    it('clearing the field removes the key from the credential store', async () => {
        const state = installBackend({ vault: { [SECRET_KEY]: FAKE } });
        await storageService.saveAppSettings(withKey(''));
        expect(state.vault.has(SECRET_KEY)).toBe(false);
        expect(state.row).not.toContain(FAKE);
    });
});
