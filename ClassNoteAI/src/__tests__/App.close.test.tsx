/** Shared custom-button and native close lifecycle. */
import { describe, it, expect, vi } from 'vitest';

// pdfjs-dist references browser-only globals (DOMMatrix) at module load.
// App.tsx → ragService → pdfToImageService transitively imports it, so
// stub it before App's module factory runs.
vi.mock('pdfjs-dist', () => ({
    GlobalWorkerOptions: { workerSrc: '' },
    getDocument: vi.fn(() => ({
        promise: Promise.reject(new Error('not used in App.close tests')),
    })),
}));

import { createCloseRequestHandler, isPriorSession } from '../App';
import type { RecordingSessionState } from '../services/recordingSessionService';

function fixture(status: RecordingSessionState['status']) {
    const state: RecordingSessionState = {
        status, lectureId: 'lecture-1', elapsed: 125, segments: [], currentText: '',
    };
    const ask = vi.fn(async () => true);
    const warning = vi.fn();
    const destroy = vi.fn(async () => undefined);
    const quit = vi.fn(async () => undefined);
    const canAsk = vi.fn(() => true);
    const mustFinalizeSync = vi.fn(async () => {
        state.status = 'stopped';
        state.stopPhase = 'done';
        return true;
    });
    const installingUpdate = { current: false };
    const request = createCloseRequestHandler({
        installingUpdate,
        recordingSession: { getState: () => ({ ...state }), mustFinalizeSync },
        confirm: { ask, canAsk }, toast: { warning }, win: { destroy }, quit,
    });
    const event = { preventDefault: vi.fn() };
    return { installingUpdate, state, ask, warning, destroy, quit, canAsk, mustFinalizeSync, request, event };
}

describe('close requests', () => {
    it('prevents native and title-bar close during update installation', async () => {
        const f = fixture('idle');
        f.installingUpdate.current = true;
        await f.request(f.event);
        await f.request();
        expect(f.event.preventDefault).toHaveBeenCalled();
        expect(f.destroy).not.toHaveBeenCalled();
        f.installingUpdate.current = false;
        await f.request();
        expect(f.destroy).toHaveBeenCalledOnce();
    });

    it.each(['idle', 'stopped'] as const)('closes %s from the title bar without prompting', async status => {
        const f = fixture(status);
        await f.request();
        expect(f.destroy).toHaveBeenCalledTimes(1);
        expect(f.ask).not.toHaveBeenCalled();
        expect(f.mustFinalizeSync).not.toHaveBeenCalled();
    });

    it('handles a native close exactly once', async () => {
        const f = fixture('idle');
        await f.request(f.event);
        expect(f.event.preventDefault).toHaveBeenCalledTimes(1);
        expect(f.destroy).toHaveBeenCalledTimes(1);
    });

    it.each(['recording', 'paused'] as const)('can cancel closing while %s', async status => {
        const f = fixture(status);
        f.ask.mockResolvedValueOnce(false);
        await f.request(f.event);
        expect(f.event.preventDefault).toHaveBeenCalledTimes(1);
        expect(f.ask).toHaveBeenCalledWith(expect.objectContaining({
            title: '正在錄音', message: expect.stringContaining('2 分鐘'), variant: 'danger',
        }));
        expect(f.mustFinalizeSync).not.toHaveBeenCalled();
        expect(f.destroy).not.toHaveBeenCalled();
        await f.request();
        expect(f.destroy).toHaveBeenCalledTimes(1);
    });

    it('deduplicates native and custom requests through prompt and save', async () => {
        const f = fixture('recording');
        let saved!: () => void;
        f.mustFinalizeSync.mockImplementationOnce(() => new Promise(resolve => {
            saved = () => {
                f.state.status = 'stopped';
                f.state.stopPhase = 'done';
                resolve(true);
            };
        }));
        const first = f.request();
        await f.request(f.event);
        expect(f.event.preventDefault).toHaveBeenCalledTimes(1);
        expect(f.ask).toHaveBeenCalledTimes(1);
        expect(f.mustFinalizeSync).toHaveBeenCalledTimes(1);
        await f.request();
        expect(f.destroy).not.toHaveBeenCalled();
        saved();
        await first;
        expect(f.destroy).toHaveBeenCalledTimes(1);
    });

    it('protects an ordinary stop in progress', async () => {
        const f = fixture('stopping');
        await f.request(f.event);
        expect(f.event.preventDefault).toHaveBeenCalledTimes(1);
        expect(f.destroy).not.toHaveBeenCalled();
        expect(f.mustFinalizeSync).not.toHaveBeenCalled();
        expect(f.warning).toHaveBeenCalled();
    });

    it('does not close on save failure and requires explicit confirmation to leave', async () => {
        const f = fixture('recording');
        f.mustFinalizeSync.mockImplementationOnce(async () => {
            f.state.status = 'stopped';
            f.state.stopPhase = 'failed';
            return false;
        });
        await f.request(f.event);
        expect(f.warning).toHaveBeenCalled();
        expect(f.destroy).not.toHaveBeenCalled();
        f.ask.mockResolvedValueOnce(false);
        await f.request();
        expect(f.destroy).not.toHaveBeenCalled();
        await f.request();
        expect(f.destroy).toHaveBeenCalledTimes(1);
    });

    it('does not stop a different session started while the dialog was open', async () => {
        const f = fixture('recording');
        const pending = f.request();
        f.state.lectureId = 'lecture-2';
        await pending;
        expect(f.mustFinalizeSync).not.toHaveBeenCalled();
        expect(f.destroy).not.toHaveBeenCalled();
    });
});

describe('app-level quit', () => {
    it.each(['recording', 'paused'] as const)('saves before quitting the whole app while %s', async status => {
        const f = fixture(status);
        f.quit.mockImplementationOnce(async () => { expect(f.state.status).toBe('stopped'); });
        await f.request(undefined, 'app');
        expect(f.ask).toHaveBeenCalledWith(expect.objectContaining({ title: '正在錄音', confirmLabel: '儲存並關閉' }));
        expect(f.mustFinalizeSync).toHaveBeenCalledOnce();
        expect(f.quit).toHaveBeenCalledOnce();
        expect(f.destroy).not.toHaveBeenCalled();
    });

    it('keeps recording when cancelled, and a later window close stays a window close', async () => {
        const f = fixture('recording');
        f.ask.mockResolvedValueOnce(false);
        await f.request(undefined, 'app');
        expect(f.mustFinalizeSync).not.toHaveBeenCalled();
        expect(f.quit).not.toHaveBeenCalled();
        await f.request();
        expect(f.quit).not.toHaveBeenCalled();
        expect(f.destroy).toHaveBeenCalledOnce();
    });

    it('joins a close that is already saving instead of saving or exiting twice', async () => {
        const f = fixture('recording');
        let saved!: () => void;
        f.mustFinalizeSync.mockImplementationOnce(() => new Promise(resolve => {
            saved = () => { f.state.status = 'stopped'; f.state.stopPhase = 'done'; resolve(true); };
        }));
        const closing = f.request();
        await f.request(undefined, 'app');
        await f.request(undefined, 'app');
        await vi.waitFor(() => expect(f.mustFinalizeSync).toHaveBeenCalled());
        saved();
        await closing;
        expect(f.ask).toHaveBeenCalledOnce();
        expect(f.mustFinalizeSync).toHaveBeenCalledOnce();
        expect(f.quit).toHaveBeenCalledOnce();
        expect(f.destroy).not.toHaveBeenCalled();
    });

    it('waits for an ordinary save, then quits on the next request', async () => {
        const f = fixture('stopping');
        await f.request(undefined, 'app');
        expect(f.warning).toHaveBeenCalled();
        expect(f.quit).not.toHaveBeenCalled();
        f.state.status = 'stopped';
        await f.request(undefined, 'app');
        expect(f.quit).toHaveBeenCalledOnce();
    });

    it('saves and quits without a dialog when none is mounted to answer', async () => {
        const f = fixture('recording');
        f.canAsk.mockReturnValue(false);
        await f.request(undefined, 'app');
        expect(f.ask).not.toHaveBeenCalled();
        expect(f.mustFinalizeSync).toHaveBeenCalledOnce();
        expect(f.quit).toHaveBeenCalledOnce();
    });
});

it('recovery skips live sessions and lectures created while booting', () => {
    const { state } = fixture('recording');
    const boot = Date.parse('2026-05-01T12:00:00Z');
    expect(isPriorSession({ id: 'lecture-1' }, state, boot)).toBe(false);
    expect(isPriorSession({ id: 'new', createdAt: '2026-05-01T12:00:01Z' }, state, boot)).toBe(false);
    expect(isPriorSession({ id: 'old', createdAt: '2026-05-01T11:59:59Z' }, state, boot)).toBe(true);
});
