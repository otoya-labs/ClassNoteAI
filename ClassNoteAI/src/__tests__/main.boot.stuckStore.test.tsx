/**
 * Launch must never wait on the OS credential store (#167).
 *
 * A locked keychain makes macOS show a password prompt and the read
 * blocks until someone answers. The first screen has to be there anyway,
 * and a user who never saved a key must not trigger a keychain call at
 * all. This drives the real entry point (src/main.tsx).
 */
import { screen } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { expect, it, vi } from 'vitest';

vi.mock('pdfjs-dist', () => ({ GlobalWorkerOptions: { workerSrc: '' }, getDocument: vi.fn() }));
vi.mock('../services/agentAutomationService', () => ({ useAgentAutomationBridge: vi.fn() }));
vi.mock('../services/agentWorkflowService', () => ({ useAgentWorkflowBridge: vi.fn() }));
vi.mock('../services/agentAiStateService', () => ({ useAgentAiStateBridge: vi.fn() }));
vi.mock('../services/storageService', () => ({
    storageService: {
        getAppSettings: vi.fn(async () => ({})),
        saveAppSettings: vi.fn(async () => {}),
    },
}));

const MARKER = 'classnote-credential-store-in-use';

function credentialStoreCalls(): string[] {
    return vi.mocked(invoke).mock.calls
        .map(([cmd]) => cmd as string)
        .filter((cmd) => cmd.startsWith('secure_store_'));
}

function mountPoint(): void {
    document.body.innerHTML = '<div id="root"></div>';
    vi.spyOn(console, 'warn').mockImplementation(() => {});
}

it('credential store never answers: the first screen still appears', async () => {
    mountPoint();
    localStorage.setItem(MARKER, '1'); // this install has stored keys before
    vi.mocked(invoke).mockImplementation((cmd: string) =>
        cmd === 'secure_store_load' ? new Promise(() => {}) : Promise.resolve(null));

    await import('../main');
    // Generous timeout for a loaded CI box; the point is that it appears at
    // all while the store is still silent (keyStore.secure.test.ts checks
    // the timing of the non-blocking path itself).
    expect(await screen.findByPlaceholderText('用戶名 (Username)', {}, { timeout: 15_000 })).toBeInTheDocument();

    expect(credentialStoreCalls()).toEqual(['secure_store_load']); // asked once, still unanswered
    const { getKeyStoreStatus } = await import('../services/llm/keyStore');
    expect(getKeyStoreStatus()).toBe('pending');
}, 30_000);
