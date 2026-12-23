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

function credentialStoreCalls(): string[] {
    return vi.mocked(invoke).mock.calls
        .map(([cmd]) => cmd as string)
        .filter((cmd) => cmd.startsWith('secure_store_'));
}

function mountPoint(): void {
    document.body.innerHTML = '<div id="root"></div>';
    vi.spyOn(console, 'warn').mockImplementation(() => {});
}

it('new user: the first screen appears with zero credential-store calls', async () => {
    mountPoint();
    await import('../main');
    expect(await screen.findByPlaceholderText('用戶名 (Username)', {}, { timeout: 15_000 })).toBeInTheDocument();
    // Let every boot-time effect and microtask run.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(credentialStoreCalls()).toEqual([]);
}, 30_000);
