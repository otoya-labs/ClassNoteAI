/**
 * WebKit keeps about 1.3 seconds of microphone sound while the audio context is
 * suspended. After a shorter pause the old source node played that first and
 * then ran 5% too fast until it had caught up. A new source node starts at the
 * present. Only the wiring can be checked here; the speed was measured in the app.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AudioRecorder } from '../audioRecorder';

vi.mock('../toastService', () => ({ toastService: { warning: vi.fn() } }));

type FakeNode = { connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn>; gain: { value: number }; onaudioprocess: null };
const node = (): FakeNode => ({ connect: vi.fn(), disconnect: vi.fn(), gain: { value: 1 }, onaudioprocess: null });

const track = {
    readyState: 'live', label: 'Fake Mic', stop: vi.fn(),
    getSettings: () => ({ deviceId: 'd', sampleRate: 48000, channelCount: 1 }),
};
const stream = { getTracks: () => [track], getAudioTracks: () => [track] } as unknown as MediaStream;
let sources: { stream: MediaStream; node: FakeNode }[];
let processor: FakeNode;
let events: string[];
let refuseSource: boolean;

beforeEach(() => {
    sources = [];
    events = [];
    refuseSource = false;
    processor = node();
    Object.defineProperty(globalThis.navigator, 'mediaDevices', {
        configurable: true, value: { getUserMedia: vi.fn(async () => stream) },
    });
    vi.stubGlobal('AudioContext', class {
        state = 'running';
        sampleRate = 48000;
        destination = {};
        createMediaStreamSource = (from: MediaStream) => {
            if (refuseSource) throw new Error('InvalidStateError');
            const source = { stream: from, node: node() };
            sources.push(source);
            events.push('source');
            return source.node;
        };
        createScriptProcessor = () => processor;
        createGain = node;
        suspend = async () => { this.state = 'suspended'; };
        resume = async () => { this.state = 'running'; events.push('resume'); };
    });
});
afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    Object.defineProperty(globalThis.navigator, 'mediaDevices', { configurable: true, value: undefined });
});

it('reads the same microphone through a new source after a pause', async () => {
    const recorder = new AudioRecorder();
    await recorder.start();
    recorder.pause();
    events = [];
    await recorder.resume();

    expect(sources).toHaveLength(2);
    expect(sources[1].stream).toBe(stream);
    expect(sources[1].node.connect).toHaveBeenCalledWith(processor);
    expect(sources[0].node.disconnect).toHaveBeenCalled();
    // Before the sound runs again, or the start would still come from the old one.
    expect(events).toEqual(['source', 'resume']);
    expect(track.stop).not.toHaveBeenCalled();
    expect(recorder.getStatus()).toBe('recording');

    await recorder.stop();
    expect(sources[1].node.disconnect).toHaveBeenCalled();
});

it('goes on with the old source when a new one cannot be made', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const recorder = new AudioRecorder();
    await recorder.start();
    recorder.pause();
    refuseSource = true;
    await recorder.resume();
    expect(sources[0].node.disconnect).not.toHaveBeenCalled();
    expect(recorder.getStatus()).toBe('recording');
    await recorder.stop();
});
