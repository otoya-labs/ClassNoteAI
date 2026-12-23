/**
 * Regression tests for the second review round of the credential-store
 * migration (#167): the in-use marker failing to persist, and logging
 * out while the background load is still pending.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';

const FAKE = 'test-key-not-real-123';
const MARKER = 'classnote-credential-store-in-use';

type Vault = Map<string, string>;

/** Stand-in for the Rust vault. `gate` holds `secure_store_load` open until released. */
function installVault(vault: Vault, gate?: Promise<void>) {
    vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
        const a = (args ?? {}) as { entries?: Record<string, string>; keys?: string[] };
        if (cmd === 'secure_store_load') {
            if (gate) await gate;
            return Object.fromEntries(vault);
        }
        if (cmd === 'secure_store_put') {
            for (const [k, v] of Object.entries(a.entries ?? {})) vault.set(k, v);
            return null;
        }
        if (cmd === 'secure_store_remove') {
            for (const k of a.keys ?? []) vault.delete(k);
            return null;
        }
        return null;
    });
}

/** Give the shared localStorage mock `length` / `key()`; optionally refuse some writes. */
function makeStorageEnumerable(seed: Record<string, string>, refuseWrite: (k: string) => boolean = () => false) {
    const keys = new Set<string>();
    const realSet = localStorage.setItem.bind(localStorage);
    const realRemove = localStorage.removeItem.bind(localStorage);
    for (const [k, v] of Object.entries(seed)) {
        keys.add(k);
        realSet(k, v);
    }
    vi.spyOn(localStorage, 'setItem').mockImplementation((k: string, v: string) => {
        if (refuseWrite(k)) throw new DOMException('quota', 'QuotaExceededError');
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
}

async function load() {
    const mod = await import('../keyStore');
    const { toastService } = await import('../../toastService');
    return { ...mod, warning: vi.spyOn(toastService, 'warning') };
}

/** A fresh module instance over the same localStorage + vault = the next app launch. */
async function relaunch() {
    vi.resetModules();
    return load();
}

beforeEach(() => {
    vi.resetModules();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
    vi.restoreAllMocks();
    delete (localStorage as unknown as Record<string, unknown>).length;
    delete (localStorage as unknown as Record<string, unknown>).key;
});

describe('in-use marker cannot be written (localStorage full)', () => {
    const noMarker = (k: string) => k === MARKER;

    it('migration: the key is still found on the next launch', async () => {
        const vault: Vault = new Map();
        installVault(vault);
        makeStorageEnumerable({ 'llm.alex.openai.apiKey': FAKE }, noMarker);

        const first = await load();
        await first.initKeyStore();
        expect(first.secretStore.get('llm.alex.openai.apiKey')).toBe(FAKE);

        const second = await relaunch();
        await second.initKeyStore();
        // Before the fix: plaintext deleted, no marker → store never read → key "gone".
        expect(second.secretStore.get('llm.alex.openai.apiKey')).toBe(FAKE);
    });

    it('migration: the plaintext source is kept and the user is told', async () => {
        const vault: Vault = new Map();
        installVault(vault);
        makeStorageEnumerable({ 'llm.alex.openai.apiKey': FAKE }, noMarker);

        const { initKeyStore, warning } = await load();
        const result = await initKeyStore();

        expect(localStorage.getItem('llm.alex.openai.apiKey')).toBe(FAKE);
        expect(result.migrated).toBe(0);
        await vi.waitFor(() => expect(warning).toHaveBeenCalledTimes(1));
    });

    it('new key: never reported as saved when the next launch could not find it', async () => {
        const vault: Vault = new Map();
        installVault(vault);
        makeStorageEnumerable({}, noMarker);

        const first = await load();
        await first.initKeyStore();
        const durable = await first.secretStore.setDurably('llm.default_user.openai.apiKey', FAKE);
        if (!durable) {
            await vi.waitFor(() => expect(first.warning).toHaveBeenCalled());
            expect(first.warning.mock.calls[0].join(' ')).toContain('只保留到關閉 App');
        }

        const second = await relaunch();
        await second.initKeyStore();
        const foundNextLaunch = second.secretStore.get('llm.default_user.openai.apiKey') === FAKE;
        // "Durable" must mean the next launch has it.
        expect(durable).toBe(foundNextLaunch);
    });
});

describe('logout while the background load is still pending', () => {
    const stored = (): Vault => new Map([
        ['llm.default_user.openai.apiKey', FAKE],
        ['llm.default_user.chatgpt-oauth.refreshToken', 'refresh-not-real'],
        ['llm.default_user.local-openai.connection', 'pref'],
        ['llm.someone.openai.apiKey', 'other-user-not-real'],
    ]);

    it('clears that user’s keys from the store once it answers, and never exposes them', async () => {
        const vault = stored();
        let release: () => void = () => {};
        installVault(vault, new Promise<void>((resolve) => { release = resolve; }));
        makeStorageEnumerable({ [MARKER]: '1' });

        const { initKeyStore, clearAll, keyStore, getKeyStoreStatus } = await load();
        const init = initKeyStore();
        expect(getKeyStoreStatus()).toBe('pending');

        await clearAll(); // the user logs out before the keychain has answered

        release();
        await init;
        await vi.waitFor(() => expect(vault.has('llm.default_user.openai.apiKey')).toBe(false));

        expect(keyStore.has('openai', 'apiKey')).toBe(false);
        expect(keyStore.has('chatgpt-oauth', 'refreshToken')).toBe(false);
        expect([...vault.keys()].sort()).toEqual([
            'llm.default_user.local-openai.connection', // a preference, kept on logout
            'llm.someone.openai.apiKey', // another user's
        ]);
        expect(keyStore.get('local-openai', 'connection')).toBe('pref');
    });

    it('still clears them on the next launch if the app quit before the store answered', async () => {
        const vault = stored();
        installVault(vault, new Promise<void>(() => {})); // never answers this session
        makeStorageEnumerable({ [MARKER]: '1' });

        const first = await load();
        void first.initKeyStore();
        await first.clearAll();

        // Next launch: the store answers normally.
        installVault(vault);
        const second = await relaunch();
        await second.initKeyStore();
        await second.__flushKeyStoreWrites();

        expect(second.keyStore.has('openai', 'apiKey')).toBe(false);
        expect(vault.has('llm.default_user.openai.apiKey')).toBe(false);
        expect(vault.has('llm.default_user.chatgpt-oauth.refreshToken')).toBe(false);
        expect(vault.has('llm.someone.openai.apiKey')).toBe(true);
    });

    // Review round 3: the persisted "pending logout" record only named the
    // user, so after a restart (empty cache) it also deleted the key that
    // user had saved AFTER logging back in.
    describe('initial load failed → logout → same user saves a new key → restart', () => {
        const PENDING = 'classnote-credential-store-pending-logout';

        /** The store cannot be read this session, but writes go through. */
        function installUnreadableVault(vault: Vault) {
            installVault(vault);
            const working = vi.mocked(invoke).getMockImplementation()!;
            vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
                if (cmd === 'secure_store_load') throw new Error('load unavailable');
                return working(cmd, args as never);
            });
        }

        it('the new key survives; what was there before the logout is removed', async () => {
            const vault = stored();
            installUnreadableVault(vault);
            makeStorageEnumerable({ [MARKER]: '1' });

            const first = await load();
            await first.initKeyStore();
            expect(first.getKeyStoreStatus()).toBe('unavailable');
            await first.clearAll(); // logout
            first.keyStore.set('openai', 'apiKey', 'new-key-not-real'); // same user, back in
            await first.__flushKeyStoreWrites();
            expect(vault.get('llm.default_user.openai.apiKey')).toBe('new-key-not-real');

            installVault(vault); // next launch: the store answers
            const second = await relaunch();
            await second.initKeyStore();
            await second.__flushKeyStoreWrites();

            expect(vault.get('llm.default_user.openai.apiKey')).toBe('new-key-not-real');
            expect(second.keyStore.get('openai', 'apiKey')).toBe('new-key-not-real');
            // Saving one new key must not cancel the logout for the rest.
            expect(vault.has('llm.default_user.chatgpt-oauth.refreshToken')).toBe(false);
            expect(second.keyStore.has('chatgpt-oauth', 'refreshToken')).toBe(false);
            expect(vault.get('llm.someone.openai.apiKey')).toBe('other-user-not-real');
            expect(localStorage.getItem(PENDING)).toBeNull(); // record consumed
        });

        it('a key whose save did NOT reach the store is not exempted (the old value must go)', async () => {
            const vault = stored();
            installVault(vault);
            const working = vi.mocked(invoke).getMockImplementation()!;
            vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
                if (cmd === 'secure_store_load') throw new Error('load unavailable');
                if (cmd === 'secure_store_put') throw new Error('write unavailable');
                return working(cmd, args as never);
            });
            makeStorageEnumerable({ [MARKER]: '1' });

            const first = await load();
            await first.initKeyStore();
            await first.clearAll();
            first.keyStore.set('openai', 'apiKey', 'new-key-not-real'); // never stored
            await first.__flushKeyStoreWrites();
            expect(vault.get('llm.default_user.openai.apiKey')).toBe(FAKE); // pre-logout value still there

            installVault(vault);
            const second = await relaunch();
            await second.initKeyStore();
            await second.__flushKeyStoreWrites();

            expect(vault.has('llm.default_user.openai.apiKey')).toBe(false);
            expect(second.keyStore.has('openai', 'apiKey')).toBe(false);
        });

        it('a second logout also removes the key saved in between', async () => {
            const vault = stored();
            installUnreadableVault(vault);
            makeStorageEnumerable({ [MARKER]: '1' });

            const first = await load();
            await first.initKeyStore();
            await first.clearAll();
            first.keyStore.set('openai', 'apiKey', 'new-key-not-real');
            await first.__flushKeyStoreWrites();
            // Simulate the in-session delete failing, so only the record can finish the job.
            const working = vi.mocked(invoke).getMockImplementation()!;
            vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
                if (cmd === 'secure_store_remove') throw new Error('delete unavailable');
                return working(cmd, args as never);
            });
            await first.clearAll(); // logs out again
            expect(vault.get('llm.default_user.openai.apiKey')).toBe('new-key-not-real');

            installVault(vault);
            const second = await relaunch();
            await second.initKeyStore();
            await second.__flushKeyStoreWrites();
            expect(vault.has('llm.default_user.openai.apiKey')).toBe(false);
        });

        it('still honours a record written by the previous build (plain list of users)', async () => {
            const vault = stored();
            installVault(vault);
            makeStorageEnumerable({ [MARKER]: '1', [PENDING]: JSON.stringify(['default_user']) });

            const { initKeyStore, __flushKeyStoreWrites } = await load();
            await initKeyStore();
            await __flushKeyStoreWrites();
            expect(vault.has('llm.default_user.openai.apiKey')).toBe(false);
            expect(vault.has('llm.someone.openai.apiKey')).toBe(true);
        });
    });

    it('keeps a key the same user saves again after logging back in', async () => {
        const vault = stored();
        let release: () => void = () => {};
        installVault(vault, new Promise<void>((resolve) => { release = resolve; }));
        makeStorageEnumerable({ [MARKER]: '1' });

        const { initKeyStore, clearAll, keyStore, __flushKeyStoreWrites } = await load();
        const init = initKeyStore();
        await clearAll();
        keyStore.set('openai', 'apiKey', 'new-key-not-real');

        release();
        await init;
        await __flushKeyStoreWrites();

        expect(keyStore.get('openai', 'apiKey')).toBe('new-key-not-real');
        expect(vault.get('llm.default_user.openai.apiKey')).toBe('new-key-not-real');
        expect(vault.has('llm.default_user.chatgpt-oauth.refreshToken')).toBe(false);
    });
});
