import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { attachQuitGuard, needsQuitGuard } from '../quitGuard';
import type { RecordingSessionState } from '../recordingSessionService';

const base: RecordingSessionState = { status: 'idle', elapsed: 0, segments: [], currentText: '' };

function session() {
    let emit!: (state: RecordingSessionState) => void;
    const unsubscribe = vi.fn();
    return {
        subscribe: (cb: typeof emit) => { emit = cb; cb(base); return unsubscribe; },
        set: (patch: Partial<RecordingSessionState>) => emit({ ...base, ...patch }),
        unsubscribe,
    };
}
const calls = () => vi.mocked(invoke).mock.calls.map(([command, args]) =>
    args ? (args as { active: boolean }).active : command);

describe('attachQuitGuard', () => {
    beforeEach(() => { vi.mocked(invoke).mockClear(); });

    it('guards recording, paused, saving and failed saves, and reports only changes', async () => {
        const s = session();
        await attachQuitGuard(s, vi.fn());
        s.set({ status: 'recording' });
        s.set({ status: 'recording', elapsed: 1 });
        s.set({ status: 'paused' });
        s.set({ status: 'stopping' });
        expect(calls()).toEqual([false, true]);
        s.set({ status: 'stopped', stopPhase: 'failed' });
        expect(calls()).toEqual([false, true]);
        s.set({ status: 'stopped', stopPhase: 'done' });
        expect(calls()).toEqual([false, true, false]);
    });

    it.each([
        [{ status: 'recording' }, true],
        [{ status: 'paused' }, true],
        [{ status: 'stopping' }, true],
        [{ status: 'stopped', stopPhase: 'failed' }, true],
        [{ status: 'stopped', stopPhase: 'done' }, false],
        [{ status: 'idle' }, false],
    ] as const)('needs a guard for %o: %s', (patch, expected) => {
        expect(needsQuitGuard({ ...base, ...patch })).toBe(expected);
    });

    it('acknowledges a quit request before handling it', async () => {
        let fire!: () => void;
        vi.mocked(listen).mockImplementationOnce(async (_name, cb) => {
            fire = () => cb({ event: 'app-quit-requested', id: 1, payload: null as never });
            return () => {};
        });
        const requestQuit = vi.fn(() => { expect(calls()).toContain('quit_guard_ack'); });
        await attachQuitGuard(session(), requestQuit);
        fire();
        expect(requestQuit).toHaveBeenCalledOnce();
    });

    it('never raises the guard when it cannot listen, and lowers it on detach', async () => {
        vi.mocked(listen).mockRejectedValueOnce(new Error('no IPC'));
        await expect(attachQuitGuard(session(), vi.fn())).rejects.toThrow('no IPC');
        expect(invoke).not.toHaveBeenCalled();

        const s = session();
        const detach = await attachQuitGuard(s, vi.fn());
        s.set({ status: 'recording' });
        detach();
        expect(s.unsubscribe).toHaveBeenCalled();
        expect(calls()).toEqual([false, true, false]);
    });
});
