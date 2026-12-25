/**
 * The local AI needs no key: its address and model are not secret. They used to
 * live in the OS credential store all the same, so with a locked or denied store
 * the local AI was gone after every restart.
 */
import { invoke } from '@tauri-apps/api/core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const connection = { endpoint: 'http://127.0.0.1:18434/v1', model: 'qwen2.5-7b-instruct' };
const stored = () => vi.mocked(invoke).mock.calls.filter(([command]) => String(command).startsWith('secure_store'));

/** Everything in memory is gone, as after closing the app; localStorage stays. */
async function restart(credentialStore: (command: string) => unknown) {
    vi.resetModules();
    const core = await import('@tauri-apps/api/core');
    vi.mocked(core.invoke).mockImplementation(async (command) => credentialStore(String(command)));
    const { initKeyStore, keyStore } = await import('../keyStore');
    const local = await import('../providers/local-openai');
    const { resolveActiveProvider } = await import('../registry');
    const { setDefaultProvider } = await import('../defaultProvider');
    await initKeyStore();
    return { ...local, keyStore, resolveActiveProvider, setDefaultProvider };
}
const locked = (command: string) => {
    if (command.startsWith('secure_store')) throw new Error('User interaction is not allowed.');
    return null;
};

/** The shared mock cannot be listed, and old entries are found by listing. */
function listableStorage(): Storage {
    const items = new Map<string, string>();
    return {
        get length() { return items.size; },
        key: (index) => [...items.keys()][index] ?? null,
        getItem: (key) => items.get(key) ?? null,
        setItem: (key, value) => { items.set(key, String(value)); },
        removeItem: (key) => { items.delete(key); },
        clear: () => items.clear(),
    };
}

afterEach(() => { vi.unstubAllGlobals(); });
beforeEach(() => {
    vi.stubGlobal('localStorage', listableStorage());
    vi.mocked(invoke).mockClear();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
});

it('is still set up after a restart when the credential store cannot be used', async () => {
    const first = await restart(locked);
    first.saveLocalConnection(connection);
    first.setDefaultProvider(first.LOCAL_PROVIDER_ID);

    const second = await restart(locked);
    expect(second.readLocalConnection()).toEqual(connection);
    expect((await second.resolveActiveProvider())?.descriptor.id).toBe(second.LOCAL_PROVIDER_ID);
});

it('does not contact the credential store when only the local AI is set up', async () => {
    const first = await restart(() => null);
    first.saveLocalConnection(connection);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(stored()).toEqual([]);
});

const OLD_KEY = 'llm.default_user.local-openai.connection';
/** A readable store in which an older version left `value`. */
const storeWith = (value: unknown) => {
    localStorage.setItem('classnote-credential-store-in-use', '1');
    return (command: string) => (command === 'secure_store_load' ? { [OLD_KEY]: JSON.stringify(value) } : null);
};

it('takes over a connection an older version kept in the credential store', async () => {
    const first = await restart(storeWith(connection));
    expect(first.readLocalConnection()).toEqual(connection);
    const second = await restart(locked);
    expect(second.readLocalConnection()).toEqual(connection);
});

it('takes over a connection from 0.7.3, also when the credential store cannot be used', async () => {
    localStorage.setItem(OLD_KEY, JSON.stringify(connection));
    const app = await restart(locked);
    expect(app.readLocalConnection()).toEqual(connection);
    localStorage.removeItem(OLD_KEY);
    expect((await restart(locked)).readLocalConnection()).toEqual(connection);
});

it('keeps a newer setting, and stays cleared, whatever the old copy says', async () => {
    const old = storeWith(connection);
    const first = await restart(old);
    first.saveLocalConnection({ ...connection, model: 'newer' });
    const second = await restart(old);
    expect(second.readLocalConnection()?.model).toBe('newer');
    second.saveLocalConnection(null);
    expect((await restart(old)).readLocalConnection()).toBeNull();
});

it('does not take over an address outside this computer', async () => {
    const app = await restart(storeWith({ endpoint: 'http://192.168.0.2:1234/v1', model: 'm' }));
    expect(app.readLocalConnection()).toBeNull();
    expect(localStorage.getItem('classnote-local-ai:default_user')).toBeNull();
});
