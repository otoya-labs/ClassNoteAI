/**
 * The microphone is opened before the speech engine loads (WebKit holds
 * getUserMedia while the window is covered). These drive the real
 * AudioRecorder against a fake device.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AudioRecorder } from '../audioRecorder';

vi.mock('../toastService', () => ({ toastService: { warning: vi.fn() } }));

const tracks: { readyState: string; stop: ReturnType<typeof vi.fn> }[] = [];
const getUserMedia = vi.fn(async () => {
    const track = {
        readyState: 'live',
        label: 'Fake Mic',
        stop: vi.fn(),
        getSettings: () => ({ deviceId: 'd', sampleRate: 48000, channelCount: 1 }),
    };
    tracks.push(track);
    return { getTracks: () => [track], getAudioTracks: () => [track] } as unknown as MediaStream;
});
const node = () => ({ connect: vi.fn(), disconnect: vi.fn(), gain: { value: 1 }, onaudioprocess: null });

beforeEach(() => {
    tracks.length = 0;
    getUserMedia.mockClear();
    Object.defineProperty(globalThis.navigator, 'mediaDevices', {
        configurable: true,
        value: { getUserMedia },
    });
    vi.stubGlobal('AudioContext', class {
        state = 'running';
        sampleRate = 48000;
        destination = {};
        createMediaStreamSource = node;
        createScriptProcessor = node;
        createGain = node;
    });
});

afterEach(() => {
    vi.unstubAllGlobals();
    Object.defineProperty(globalThis.navigator, 'mediaDevices', { configurable: true, value: undefined });
});

describe('AudioRecorder.openStream', () => {
    it('opens the microphone and start() reuses that stream', async () => {
        const recorder = new AudioRecorder();
        await recorder.openStream();
        expect(getUserMedia).toHaveBeenCalledTimes(1);
        await recorder.start();
        expect(getUserMedia).toHaveBeenCalledTimes(1);
        await recorder.stop();
        expect(tracks[0].stop).toHaveBeenCalled();
    });

    it('stop() closes a stream that start() never used', async () => {
        const recorder = new AudioRecorder();
        await recorder.openStream();
        await recorder.stop();
        expect(tracks[0].stop).toHaveBeenCalled();
    });

    it('start() refuses a microphone that dropped out in between, and closes it', async () => {
        const recorder = new AudioRecorder();
        await recorder.openStream();
        tracks[0].readyState = 'ended';
        await expect(recorder.start()).rejects.toThrow('麥克風在準備錄音時中斷了');
        expect(tracks[0].stop).toHaveBeenCalled();
    });
});
