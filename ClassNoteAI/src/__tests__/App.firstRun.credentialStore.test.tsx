import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { AuthProvider } from '../contexts/AuthContext';
import { keyStore } from '../services/llm/keyStore';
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

it('warns inside the setup wizard when the system credential store rejects the key (#167)', async () => {
    setMockInvokeResult('is_setup_complete', false);
    setMockInvokeResult('secure_store_put', new Error('keyring unavailable'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    render(<AuthProvider><App /></AuthProvider>);
    const login = screen.getByPlaceholderText('用戶名 (Username)');
    fireEvent.change(login, { target: { value: 'student' } });
    fireEvent.keyDown(login, { key: 'Enter' });
    fireEvent.click(await screen.findByRole('button', { name: /開始設置/ }));
    fireEvent.click(screen.getByRole('button', { name: /繼續/ }));
    fireEvent.click(await screen.findByRole('button', { name: /GitHub Models/ }));
    fireEvent.change(screen.getByPlaceholderText('ghp_...'), { target: { value: 'test-token' } });
    fireEvent.click(screen.getByRole('button', { name: '儲存並繼續' }));

    // The wizard has no main-app chrome; the toast must still be on screen.
    expect(await screen.findByText(/無法存入/)).toBeInTheDocument();
    expect(screen.getByText(/只保留到關閉 App/)).toBeInTheDocument();
    // Usable for this session, and never written as plain text.
    expect(keyStore.get('github-models', 'pat')).toBe('test-token');
    expect(localStorage.getItem('llm.student.github-models.pat')).toBeNull();
});
