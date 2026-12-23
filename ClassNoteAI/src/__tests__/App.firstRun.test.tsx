import { fireEvent, render, screen } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { fetch } from '@tauri-apps/plugin-http';
import { expect, it, vi } from 'vitest';
import { AuthProvider } from '../contexts/AuthContext';
import { getDefaultProvider } from '../services/llm/defaultProvider';
import { keyStore, secretStore } from '../services/llm/keyStore';
import { useAgentAiStateBridge } from '../services/agentAiStateService';
import { setMockInvokeResult } from '../test/setup';
import App from '../App';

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

it('first-run provider configuration waits for login and belongs to the named account', async () => {
    setMockInvokeResult('is_setup_complete', false);
    render(<AuthProvider><App /></AuthProvider>);
    expect(invoke).not.toHaveBeenCalledWith('is_setup_complete');
    expect(screen.queryByText('開始設置')).toBeNull();
    const login = screen.getByPlaceholderText('用戶名 (Username)');
    fireEvent.change(login, { target: { value: 'student' } });
    fireEvent.keyDown(login, { key: 'Enter' });
    fireEvent.click(await screen.findByRole('button', { name: /開始設置/ }));
    fireEvent.click(screen.getByRole('button', { name: /繼續/ }));
    fireEvent.click(await screen.findByRole('button', { name: /GitHub Models/ }));
    expect(getDefaultProvider()).toBeUndefined();
    fireEvent.change(screen.getByPlaceholderText('ghp_...'), { target: { value: 'test-token' } });
    fireEvent.click(screen.getByRole('button', { name: '儲存並繼續' }));
    expect(await screen.findByText('錄音與隱私提醒')).toBeInTheDocument();
    expect(getDefaultProvider()).toBe('github-models');
    expect(keyStore.get('github-models', 'pat')).toBe('test-token');
    expect(secretStore.get('llm.student.github-models.pat')).toBe('test-token');
    expect(secretStore.get('llm.default_user.github-models.pat')).toBeNull();
    // #167 — the token goes to the OS credential store, never localStorage.
    expect(invoke).toHaveBeenCalledWith('secure_store_put', {
        entries: { 'llm.student.github-models.pat': 'test-token' },
    });
    expect(localStorage.getItem('llm.student.github-models.pat')).toBeNull();
    expect(useAgentAiStateBridge).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
});
