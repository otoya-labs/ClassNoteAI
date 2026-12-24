/** A crash while the quit prompt is open must not make the app unquittable. */
import { act, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

vi.mock('pdfjs-dist', () => ({ GlobalWorkerOptions: { workerSrc: '' }, getDocument: vi.fn() }));

import { createCloseRequestHandler } from '../App';
import ConfirmDialog from '../components/ConfirmDialog';
import ErrorBoundary from '../components/ErrorBoundary';
import { confirmService } from '../services/confirmService';
import { attachQuitGuard } from '../services/quitGuard';
import type { RecordingSessionState } from '../services/recordingSessionService';

function Page({ crashed }: { crashed: boolean }) {
    if (crashed) throw new Error('render crash');
    return null;
}
const tree = (crashed: boolean) => (
    <ErrorBoundary><Page crashed={crashed} /><ConfirmDialog /></ErrorBoundary>
);

it('saves and quits on the next request after the page crashed under the prompt', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const state: RecordingSessionState = {
        status: 'recording', lectureId: 'L', elapsed: 60, segments: [], currentText: '',
    };
    let quitRequested!: () => void;
    vi.mocked(listen).mockImplementationOnce(async (_name, cb) => {
        quitRequested = () => cb({ event: 'app-quit-requested', id: 1, payload: null as never });
        return () => {};
    });
    const mustFinalizeSync = vi.fn(async () => { state.status = 'stopped'; state.stopPhase = 'done'; return true; });
    const quit = vi.fn(async () => undefined);
    const request = createCloseRequestHandler({
        recordingSession: { getState: () => ({ ...state }), mustFinalizeSync },
        confirm: confirmService, toast: { warning: vi.fn() }, win: { destroy: vi.fn() }, quit,
    });
    await attachQuitGuard(
        { subscribe: cb => { cb(state); return () => {}; } },
        () => void request(undefined, 'app'),
    );
    const view = render(tree(false));

    await act(async () => quitRequested());
    expect(screen.getByText('正在錄音')).toBeInTheDocument();
    await act(async () => view.rerender(tree(true)));
    expect(screen.queryByText('正在錄音')).toBeNull();
    // The unanswered prompt counts as cancelled: nothing saved, still recording.
    expect(mustFinalizeSync).not.toHaveBeenCalled();
    expect(quit).not.toHaveBeenCalled();

    await act(async () => quitRequested());
    expect(mustFinalizeSync).toHaveBeenCalledOnce();
    expect(quit).toHaveBeenCalledOnce();
    expect(vi.mocked(invoke).mock.calls.filter(([command]) => command === 'quit_guard_ack')).toHaveLength(2);
});
