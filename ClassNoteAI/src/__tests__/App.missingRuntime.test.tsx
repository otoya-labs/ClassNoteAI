import { render, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { AuthProvider } from '../contexts/AuthContext';
import { authService } from '../services/authService';
import { toastService } from '../services/toastService';
import { setMockInvokeResult } from '../test/setup';
import App from '../App';

vi.mock('pdfjs-dist', () => ({ GlobalWorkerOptions: { workerSrc: '' }, getDocument: vi.fn() }));
vi.mock('../components/MainWindow', () => ({ default: () => null }));

it.each([
    ['says what is missing until the user dismisses it', true, '找不到語音辨識元件 ONNX Runtime'],
    ['says so before the first-run setup downloads a model', false, '找不到語音辨識元件 ONNX Runtime'],
    ['says nothing when speech recognition can run', true, null],
])('%s', async (_name, setupDone, problem) => {
    await authService.setCurrentUser('student');
    setMockInvokeResult('is_setup_complete', setupDone);
    setMockInvokeResult('get_onnx_problem', problem);
    setMockInvokeResult('list_courses', []);
    setMockInvokeResult('list_lectures', []);
    setMockInvokeResult('list_pending_actions', []);
    const { invoke } = await import('@tauri-apps/api/core');
    const show = vi.spyOn(toastService, 'show');
    const { unmount } = render(<AuthProvider><App /></AuthProvider>);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('get_onnx_problem'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const shown = show.mock.calls.filter(([toast]) => toast.message === '現在不能產生字幕');
    expect(shown.map(([toast]) => toast)).toEqual(
        problem ? [expect.objectContaining({ detail: problem, type: 'error', durationMs: 0 })] : []);
    unmount();
}, 20_000); // the first case also loads the whole app
