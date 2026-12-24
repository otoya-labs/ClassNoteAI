import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { RecordingSessionState } from './recordingSessionService';

/** States in which closing asks, waits or warns instead of closing at once. */
export function needsQuitGuard(state: RecordingSessionState): boolean {
    return state.status === 'recording' || state.status === 'paused' ||
        state.status === 'stopping' || state.stopPhase === 'failed';
}

/**
 * Route an app-level quit (Cmd+Q, Dock) through the close handler while a
 * recording needs saving. See src-tauri/src/quit_guard.rs. The guard is only
 * raised once the listener exists; without it, quitting stays immediate.
 */
export async function attachQuitGuard(
    session: { subscribe: (cb: (state: RecordingSessionState) => void) => () => void },
    requestQuit: () => void,
): Promise<() => void> {
    const send = (command: string, args?: Record<string, unknown>) =>
        void invoke(command, args).catch(err => console.warn(`[quitGuard] ${command} failed:`, err));

    const unlisten = await listen('app-quit-requested', () => {
        // Answer first: Rust exits the app if the page looks dead.
        send('quit_guard_ack');
        requestQuit();
    });
    let active = false;
    send('quit_guard_set', { active }); // A reloaded page starts out idle.
    const unsubscribe = session.subscribe(state => {
        const next = needsQuitGuard(state);
        if (next === active) return;
        active = next;
        send('quit_guard_set', { active });
    });
    return () => {
        unsubscribe();
        unlisten();
        send('quit_guard_set', { active: false });
    };
}
