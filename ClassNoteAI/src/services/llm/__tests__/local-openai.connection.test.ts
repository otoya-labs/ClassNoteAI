/**
 * The local AI needs no key: its address and model are not secret. They used to
 * live in the OS credential store all the same, so with a locked or denied store
 * the local AI was gone after every restart.
 */
import { invoke } from '@tauri-apps/api/core';
import { beforeEach, expect, it, vi } from 'vitest';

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

beforeEach(() => {
    localStorage.clear();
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

it('takes over a connection an older version kept in the credential store', async () => {
    const first = await restart(() => null);
    first.keyStore.set(first.LOCAL_PROVIDER_ID, 'connection', JSON.stringify(connection));
    expect(first.readLocalConnection()).toEqual(connection);

    const second = await restart(locked);
    expect(second.readLocalConnection()).toEqual(connection);
});

it('stays cleared, also when the old copy cannot be removed from the credential store', async () => {
    const first = await restart(() => null);
    first.keyStore.set(first.LOCAL_PROVIDER_ID, 'connection', JSON.stringify(connection));
    first.readLocalConnection();
    first.saveLocalConnection(null);
    expect(first.readLocalConnection()).toBeNull();
    // The old copy turns up again.
    first.keyStore.set(first.LOCAL_PROVIDER_ID, 'connection', JSON.stringify(connection));
    expect(first.readLocalConnection()).toBeNull();
});
