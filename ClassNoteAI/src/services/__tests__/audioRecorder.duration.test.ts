import { afterEach, expect, it, vi } from 'vitest';
import { AudioRecorder } from '../audioRecorder';

afterEach(() => {
  vi.unstubAllGlobals();
});

it('keeps full lecture duration after the two-minute PCM window rolls over', async () => {
  const sampleRate = 16_000;
  const frame = new Float32Array(sampleRate / 2);
  const inputBuffer = { sampleRate, getChannelData: () => frame };
  const node = { connect() {}, disconnect() {} };
  const processor = {
    ...node,
    onaudioprocess: null as ((event: { inputBuffer: typeof inputBuffer }) => void) | null,
  };
  vi.stubGlobal('AudioContext', class {
    createMediaStreamSource() { return node; }
    createScriptProcessor() { return processor; }
    createGain() { return { ...node, gain: { value: 1 } }; }
    async close() {}
  });
  vi.stubGlobal('navigator', {
    mediaDevices: {
      getUserMedia: async () => ({ getAudioTracks: () => [], getTracks: () => [] }),
    },
  });

  const recorder = new AudioRecorder();
  recorder.enablePersistence('lecture-1');
  try {
    await recorder.start();
    for (let i = 0; i < 241; i++) processor.onaudioprocess!({ inputBuffer });
    recorder.pause();
    processor.onaudioprocess!({ inputBuffer });
    await recorder.resume();
    processor.onaudioprocess!({ inputBuffer });
    await recorder.stop();
    await recorder.finalizeToDisk('lecture-1.wav');

    expect(recorder.getRecordingInfo()?.duration).toBe(121);
    // The in-memory WAV still contains only the tail of the lecture.
    expect((await recorder.getWavData()).byteLength).toBe(44 + 120 * sampleRate * 2);

    await recorder.start();
    expect(recorder.getRecordingInfo()).toBeNull();
    processor.onaudioprocess!({ inputBuffer });
    expect(recorder.getRecordingInfo()?.duration).toBe(0.5);
  } finally {
    recorder.disablePersistence();
    await recorder.destroy();
  }
  expect(recorder.getRecordingInfo()).toBeNull();
});
