/**
 * keyStore → OS credential store (#167, CodeQL alert #21
 * js/clear-text-storage-of-sensitive-data).
 *
 * A tiny in-memory stand-in for the Rust `secure_store_*` commands lets
 * us follow one secret through: legacy plaintext → launch → migrated,
 * plaintext gone, still readable; plus new save / read / delete, logout,
 * and every failure path.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';

const FAKE = 'test-key-not-real-123';

/** Stand-in for the Rust vault. */
function installVault(initial: Record<string, string> = {}) {
    const vault = new Map(Object.entries(initial));
    const fail = { load: false, put: false, remove: false };
    vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
        const a = (args ?? {}) as { entries?: Record<string, string>; keys?: string[] };
        if (cmd === 'secure_store_load') {
            if (fail.load) throw new Error('keyring unavailable');
            return Object.fromEntries(vault);
        }
        if (cmd === 'secure_store_put') {
            if (fail.put) throw new Error('keyring write denied');
            for (const [k, v] of Object.entries(a.entries ?? {})) vault.set(k, v);
            return null;
        }
        if (cmd === 'secure_store_remove') {
            if (fail.remove) throw new Error('keyring delete denied');
            for (const k of a.keys ?? []) vault.delete(k);
            return null;
        }
        return null;
    });
    return { vault, fail };
}

/**
 * The shared test localStorage mock has no `length` / `key()`. Real
 * WebViews do, and the migration needs them — add both for these tests.
 */
function makeStorageEnumerable(seed: Record<string, string>) {
    const keys = new Set<string>();
    const realSet = localStorage.setItem.bind(localStorage);
    const realRemove = localStorage.removeItem.bind(localStorage);
    vi.spyOn(localStorage, 'setItem').mockImplementation((k: string, v: string) => {
        keys.add(k);
        realSet(k, v);
    });
    vi.spyOn(localStorage, 'removeItem').mockImplementation((k: string) => {
        keys.delete(k);
        realRemove(k);
    });
    Object.defineProperty(localStorage, 'length', { configurable: true, get: () => keys.size });
    Object.defineProperty(localStorage, 'key', {
        configurable: true,
        value: (i: number) => [...keys][i] ?? null,
    });
    for (const [k, v] of Object.entries(seed)) localStorage.setItem(k, v);
    vi.mocked(localStorage.setItem).mockClear();
}

async function load() {
    const mod = await import('../keyStore');
    const { toastService } = await import('../../toastService');
    return {
        ...mod,
        info: vi.spyOn(toastService, 'info'),
        warning: vi.spyOn(toastService, 'warning'),
    };
}

describe('keyStore · OS credential store', () => {
    beforeEach(() => {
        vi.resetModules();
        vi.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
        vi.restoreAllMocks();
        delete (localStorage as unknown as Record<string, unknown>).length;
        delete (localStorage as unknown as Record<string, unknown>).key;
    });

    describe('new save / read / delete', () => {
        it('writes the secret to the credential store and never to localStorage', async () => {
            const { vault } = installVault();
            makeStorageEnumerable({});
            const { keyStore, initKeyStore, __flushKeyStoreWrites } = await load();
            await initKeyStore();

            keyStore.set('openai', 'apiKey', FAKE);
            await __flushKeyStoreWrites();

            expect(vault.get('llm.default_user.openai.apiKey')).toBe(FAKE);
            expect(keyStore.get('openai', 'apiKey')).toBe(FAKE);
            expect(localStorage.setItem).not.toHaveBeenCalled();
            expect(localStorage.getItem('llm.default_user.openai.apiKey')).toBeNull();
        });

        it('reads back after a restart (fresh module, same vault)', async () => {
            installVault({ 'llm.default_user.openai.apiKey': FAKE });
            const { keyStore, initKeyStore, getKeyStoreStatus } = await load();
            expect(keyStore.has('openai', 'apiKey')).toBe(false);
            await initKeyStore();
            expect(getKeyStoreStatus()).toBe('secure');
            expect(keyStore.get('openai', 'apiKey')).toBe(FAKE);
        });

        it('clear() removes it from the credential store', async () => {
            const { vault } = installVault({ 'llm.default_user.openai.apiKey': FAKE });
            const { keyStore, initKeyStore, __flushKeyStoreWrites } = await load();
            await initKeyStore();
            keyStore.clear('openai', 'apiKey');
            await __flushKeyStoreWrites();
            expect(vault.size).toBe(0);
            expect(keyStore.has('openai', 'apiKey')).toBe(false);
        });
    });

    describe('migration from legacy plaintext localStorage', () => {
        const legacy = {
            'llm.alex.openai.apiKey': FAKE,
            'llm.alex.lee.github-models.pat': 'ghp_not-real',
            'llm.alex.chatgpt-oauth.accessToken': 'oauth-not-real',
            'llm.alex.local-openai.connection': '{"endpoint":"http://localhost:1234"}',
            // pre-cp75.3 single-bucket layout
            'llm.anthropic.apiKey': 'sk-ant-not-real',
        };
        const untouched = {
            'llm.defaultProvider': 'openai',
            'llm.unofficialAcknowledged.chatgpt-oauth': '1',
            'llm.usageTracker.events.v1.alex': '[]',
            'classnote.user': '{"username":"alex"}',
        };

        it('moves every legacy key, deletes the plaintext, keeps it readable', async () => {
            const { vault } = installVault();
            makeStorageEnumerable({ ...legacy, ...untouched });
            const { initKeyStore, secretStore, info } = await load();

            const result = await initKeyStore();

            expect(result).toEqual({ status: 'secure', migrated: 5 });
            for (const [k, v] of Object.entries(legacy)) {
                expect(vault.get(k), k).toBe(v);
                expect(localStorage.getItem(k), k).toBeNull();
                expect(secretStore.get(k), k).toBe(v);
            }
            for (const [k, v] of Object.entries(untouched)) {
                expect(localStorage.getItem(k), k).toBe(v);
                expect(vault.has(k), k).toBe(false);
            }
            await vi.waitFor(() => expect(info).toHaveBeenCalledTimes(1));
            expect(info.mock.calls[0].join(' ')).toContain('金鑰已移到');
            expect(info.mock.calls[0].join(' ')).not.toContain(FAKE);
        });

        it('is silent and a no-op on the next launch', async () => {
            const { vault } = installVault({ 'llm.alex.openai.apiKey': FAKE });
            makeStorageEnumerable(untouched);
            const { initKeyStore, info } = await load();
            expect(await initKeyStore()).toEqual({ status: 'secure', migrated: 0 });
            expect(vault.size).toBe(1);
            expect(invoke).not.toHaveBeenCalledWith('secure_store_put', expect.anything());
            await new Promise((r) => setTimeout(r, 20));
            expect(info).not.toHaveBeenCalled();
        });

        it('keeps the plaintext when the credential-store write fails, then retries next launch', async () => {
            const { vault, fail } = installVault();
            makeStorageEnumerable(legacy);
            fail.put = true;
            const first = await load();

            const result = await first.initKeyStore();

            expect(result).toEqual({ status: 'unavailable', migrated: 0 });
            expect(vault.size).toBe(0);
            for (const [k, v] of Object.entries(legacy)) {
                expect(localStorage.getItem(k), k).toBe(v); // nothing lost
                expect(first.secretStore.get(k), k).toBe(v); // features still work
            }
            await vi.waitFor(() => expect(first.warning).toHaveBeenCalledTimes(1));
            expect(first.warning.mock.calls[0].join(' ')).toContain('未加密');

            // Next launch: the store works again → migration completes.
            fail.put = false;
            vi.resetModules();
            const second = await load();
            expect(await second.initKeyStore()).toEqual({ status: 'secure', migrated: 5 });
            for (const [k, v] of Object.entries(legacy)) {
                expect(vault.get(k), k).toBe(v);
                expect(localStorage.getItem(k), k).toBeNull();
            }
        });

        it('keeps the plaintext when the credential store cannot even be read', async () => {
            const { fail } = installVault();
            makeStorageEnumerable(legacy);
            fail.load = true;
            const { initKeyStore, secretStore, getKeyStoreStatus, warning } = await load();

            await initKeyStore();

            expect(getKeyStoreStatus()).toBe('unavailable');
            expect(invoke).not.toHaveBeenCalledWith('secure_store_put', expect.anything());
            expect(localStorage.getItem('llm.alex.openai.apiKey')).toBe(FAKE);
            expect(secretStore.get('llm.alex.openai.apiKey')).toBe(FAKE);
            await vi.waitFor(() => expect(warning).toHaveBeenCalledTimes(1));
        });

        it('a crash after the vault write but before the plaintext delete heals itself', async () => {
            // State on disk after such a crash: both copies exist.
            const { vault } = installVault({ 'llm.alex.openai.apiKey': FAKE });
            makeStorageEnumerable({ 'llm.alex.openai.apiKey': FAKE });
            const { initKeyStore, secretStore } = await load();
            await initKeyStore();
            expect(localStorage.getItem('llm.alex.openai.apiKey')).toBeNull();
            expect(vault.get('llm.alex.openai.apiKey')).toBe(FAKE);
            expect(secretStore.get('llm.alex.openai.apiKey')).toBe(FAKE);
        });

        it('does not resurrect a key the user cleared while plaintext deletion was failing', async () => {
            installVault();
            makeStorageEnumerable({ 'llm.default_user.openai.apiKey': FAKE });
            const { keyStore } = await load();
            vi.mocked(localStorage.removeItem).mockImplementation(() => {
                throw new DOMException('blocked', 'SecurityError');
            });
            keyStore.clear('openai', 'apiKey');
            expect(keyStore.has('openai', 'apiKey')).toBe(false);
        });
    });

    describe('credential store unavailable', () => {
        it('keeps a new key for this session only, says so, and writes no plaintext', async () => {
            const { fail, vault } = installVault();
            makeStorageEnumerable({});
            fail.load = true;
            fail.put = true;
            const { keyStore, initKeyStore, __flushKeyStoreWrites, getKeyStoreStatus, warning } = await load();
            await initKeyStore();
            expect(getKeyStoreStatus()).toBe('unavailable');
            // No stored keys → nothing to warn about yet.
            expect(warning).not.toHaveBeenCalled();

            keyStore.set('openai', 'apiKey', FAKE);
            await __flushKeyStoreWrites();

            expect(keyStore.get('openai', 'apiKey')).toBe(FAKE);
            expect(vault.size).toBe(0);
            expect(localStorage.setItem).not.toHaveBeenCalled();
            await vi.waitFor(() => expect(warning).toHaveBeenCalledTimes(1));
            expect(warning.mock.calls[0].join(' ')).toContain('只保留到關閉 App');
        });

        it('never rejects', async () => {
            const { fail } = installVault();
            fail.load = true;
            const { initKeyStore } = await load();
            await expect(initKeyStore()).resolves.toEqual({ status: 'unavailable', migrated: 0 });
        });
    });

    describe('logout sweep', () => {
        it('removes only the current user’s credentials from the credential store', async () => {
            const { vault } = installVault({
                'llm.default_user.openai.apiKey': FAKE,
                'llm.default_user.chatgpt-oauth.refreshToken': 'r',
                'llm.default_user.local-openai.connection': 'pref',
                'llm.default_user.azure.endpoint': 'https://x.example',
                'llm.default_user.extra.openai.apiKey': 'other-user-with-dotted-name',
                'llm.someone.openai.apiKey': 'other-user',
            });
            const { initKeyStore, clearAll, keyStore } = await load();
            await initKeyStore();

            await clearAll();

            expect([...vault.keys()].sort()).toEqual([
                'llm.default_user.azure.endpoint',
                'llm.default_user.extra.openai.apiKey',
                'llm.default_user.local-openai.connection',
                'llm.someone.openai.apiKey',
            ]);
            expect(keyStore.has('openai', 'apiKey')).toBe(false);
            expect(keyStore.get('local-openai', 'connection')).toBe('pref');
        });

        it('also deletes plaintext copies that were never migrated', async () => {
            const { fail } = installVault();
            makeStorageEnumerable({ 'llm.default_user.openai.apiKey': FAKE });
            fail.load = true;
            const { initKeyStore, clearAll, keyStore } = await load();
            await initKeyStore();
            expect(keyStore.get('openai', 'apiKey')).toBe(FAKE);

            await clearAll();

            expect(localStorage.getItem('llm.default_user.openai.apiKey')).toBeNull();
            expect(keyStore.has('openai', 'apiKey')).toBe(false);
        });
    });

    it('isLegacyKeyStoreKey only matches keyStore entries', async () => {
        const { isLegacyKeyStoreKey } = await load();
        expect(isLegacyKeyStoreKey('llm.alex.openai.apiKey')).toBe(true);
        expect(isLegacyKeyStoreKey('llm.alex.lee.github-models.pat')).toBe(true);
        expect(isLegacyKeyStoreKey('llm.openai.apiKey')).toBe(true);
        expect(isLegacyKeyStoreKey('llm.defaultProvider')).toBe(false);
        expect(isLegacyKeyStoreKey('llm.defaultProvider.alex')).toBe(false);
        expect(isLegacyKeyStoreKey('llm.unofficialAcknowledged.chatgpt-oauth')).toBe(false);
        expect(isLegacyKeyStoreKey('llm.usageTracker.events.v1')).toBe(false);
        expect(isLegacyKeyStoreKey('llm.usageTracker.events.v1.alex')).toBe(false);
        expect(isLegacyKeyStoreKey('classnote.user')).toBe(false);
    });
});
