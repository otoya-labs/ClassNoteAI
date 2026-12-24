/**
 * WebKit holds getUserMedia while the window is covered, so the microphone has
 * to be opened while the click that started the recording still has the window
 * in front — before the speech engine loads, not after.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => [] as string[]);
const engine = vi.hoisted(() => ({ fails: false }));
const recorder = vi.hoisted(() => ({
    openStream: vi.fn(async () => { calls.push('mic'); }),
    start: vi.fn(async () => { calls.push('record'); }),
    stop: vi.fn(async () => { calls.push('release'); }),
    onChunk: vi.fn(),
    enablePersistence: vi.fn(),
    getInputDeviceInfo: vi.fn(() => null),
}));

vi.mock('../audioRecorder', () => ({
    AudioRecorder: class { constructor() { return recorder; } },
}));
vi.mock('../transcriptionService', () => ({
    transcriptionService: {
        setLectureId: vi.fn(),
        start: vi.fn(async () => {
            calls.push('engine');
            if (engine.fails) throw new Error('engine failed');
        }),
        stop: vi.fn(async () => undefined),
        detachSubtitleBridge: vi.fn(),
    },
}));
vi.mock('../subtitleService', () => ({
    subtitleService: { clear: vi.fn(), subscribe: vi.fn(() => () => undefined), getSegments: vi.fn(() => []) },
}));

import { recordingSessionService } from '../recordingSessionService';
import { audioDeviceService } from '../audioDeviceService';
import { transcriptionService } from '../transcriptionService';

describe('starting a recording', () => {
    beforeEach(() => {
        calls.length = 0;
        engine.fails = false;
        recordingSessionService.reset?.();
    });

    it('opens the microphone before loading the speech engine', async () => {
        await recordingSessionService.start('course', 'lecture');
        expect(calls.slice(0, 3)).toEqual(['mic', 'engine', 'record']);
    });

    it('closes the microphone when signed out while the engine is still loading', async () => {
        let finishLoading!: () => void;
        vi.mocked(transcriptionService.start).mockImplementationOnce(
            () => new Promise<void>((resolve) => { calls.push('engine'); finishLoading = resolve; }),
        );
        const starting = recordingSessionService.start('course', 'signed-out');
        await vi.waitFor(() => expect(calls).toContain('engine'));
        recordingSessionService.reset();
        finishLoading();
        await starting;
        expect(calls).toEqual(['mic', 'engine', 'release']);
        expect(recordingSessionService.getState().status).toBe('idle');
        expect(recordingSessionService.getState().error).toBeUndefined();
    });

    it('leaves the next session alone when signed out during device preparation', async () => {
        let finishPreparing!: () => void;
        const prepare = vi.spyOn(audioDeviceService, 'preparePreferredInputDeviceForRecording')
            .mockImplementationOnce(() => new Promise((resolve) => { finishPreparing = () => resolve(undefined); }));
        const first = recordingSessionService.start('course', 'first-user');
        await vi.waitFor(() => expect(prepare).toHaveBeenCalled());
        recordingSessionService.reset();
        await recordingSessionService.start('course', 'second-user');
        calls.length = 0;

        finishPreparing();
        await first;

        // The overtaken start must not open, record with, or close the new recorder.
        expect(calls).toEqual([]);
        prepare.mockRestore();
    });

    it('releases the microphone when the engine fails to start', async () => {
        engine.fails = true;
        await expect(recordingSessionService.start('course', 'other')).rejects.toThrow('engine failed');
        expect(calls).toEqual(['mic', 'engine', 'release']);
    });
});
