import { invoke } from '@tauri-apps/api/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AudioRecorder, type PersistenceStatus } from '../audioRecorder';

describe('AudioRecorder final PCM write', () => {
  const recorder = new AudioRecorder();
  const ipc = vi.mocked(invoke);
  const queue = (sample: number) => recorder['persistPending'].push(Int16Array.of(sample));

  afterEach(() => {
    recorder.disablePersistence();
    vi.clearAllMocks();
  });

  it('finishes an in-flight timer write before appending the tail and wrapping the WAV', async () => {
    recorder.enablePersistence('lec');
    let finish!: () => void;
    ipc.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    queue(1);
    const timerWrite = recorder.flushPersistenceNow();
    queue(2);
    const save = recorder.finalizeToDisk('final.wav');
    await Promise.resolve();
    expect(ipc).toHaveBeenCalledTimes(1);
    finish();
    await timerWrite;
    await expect(save).resolves.toBe('final.wav');
    expect(ipc.mock.calls).toEqual([
      ['append_pcm_chunk', expect.objectContaining({ data: [1] })],
      ['append_pcm_chunk', expect.objectContaining({ data: [2] })],
      ['finalize_recording', { lectureId: 'lec', finalPath: 'final.wav' }],
    ]);
  });

  it('keeps the tail for retry if the last write fails', async () => {
    recorder.enablePersistence('lec');
    queue(17);
    ipc.mockRejectedValueOnce(new Error('disk full'));
    await expect(recorder.finalizeToDisk('final.wav')).rejects.toThrow('尚未完整寫入');
    expect(ipc).toHaveBeenCalledTimes(1);
    await expect(recorder.finalizeToDisk('final.wav')).resolves.toBe('final.wav');
    expect(ipc.mock.calls[1]).toEqual(['append_pcm_chunk', expect.objectContaining({ data: [17] })]);
  });

  // The recorder used to stop writing for good after five failures. It now
  // keeps trying, so the disk has to still be full on the final write too.
  it('does not report success while the disk keeps refusing', async () => {
    recorder.enablePersistence('lec');
    queue(42);
    for (let i = 0; i < 5; i++) {
      ipc.mockRejectedValueOnce(new Error('disk full'));
      await recorder.flushPersistenceNow();
    }
    ipc.mockRejectedValueOnce(new Error('disk full'));
    await expect(recorder.finalizeToDisk('final.wav')).rejects.toThrow('尚未完整寫入');
    expect(ipc.mock.calls.some(([cmd]) => cmd === 'finalize_recording')).toBe(false);
  });
});

describe('AudioRecorder when the recording folder refuses writes', () => {
  const RATE = 48_000;
  const ipc = vi.mocked(invoke);
  let recorder: AudioRecorder;
  let seen: PersistenceStatus[];
  const last = () => seen[seen.length - 1];
  /** One entry per second of audio; the value marks which second it is. */
  const speak = (from: number, seconds: number) => {
    for (let i = from; i < from + seconds; i++) {
      recorder['persistPending'].push(new Int16Array(RATE).fill(i + 1));
    }
  };
  const writes = () => ipc.mock.calls
    .filter(([cmd]) => cmd === 'append_pcm_chunk')
    .map(([, args]) => args as { data: number[]; startSample?: number });

  beforeEach(() => {
    vi.useFakeTimers();
    ipc.mockReset();
    ipc.mockResolvedValue(null);
    recorder = new AudioRecorder();
    seen = [];
    recorder.onPersistenceChange(status => seen.push(status));
    recorder.enablePersistence('lec', 0);
  });
  afterEach(() => {
    recorder.disablePersistence();
    vi.useRealTimers();
    ipc.mockReset();
    ipc.mockResolvedValue(null);
  });

  it('reports the reason on the first failed write, within one flush interval', async () => {
    ipc.mockRejectedValue('[read_only] Failed to append PCM chunk: Permission denied');
    speak(0, 5);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(seen).toEqual([{ problem: 'read_only', diskSec: 0, unsavedSec: 5, lostSec: 0 }]);
  });

  it('keeps trying and writes everything once the disk is back', async () => {
    ipc.mockRejectedValue('[disk_full] no space');
    speak(0, 5);
    // Well past the five failures after which it used to give up.
    await vi.advanceTimersByTimeAsync(60_000);
    ipc.mockReset();
    ipc.mockResolvedValue({ bytes: 0, filled_samples: 0 });
    speak(5, 20);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(last()).toEqual({ problem: null, diskSec: 25, unsavedSec: 0, lostSec: 0 });
    // Bounded calls, in order, each saying where it belongs.
    expect(writes().map(w => w.startSample)).toEqual([0, 10 * RATE, 20 * RATE]);
    expect(writes().flatMap(w => w.data.filter((_, i) => i % RATE === 0)))
      .toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
  });

  it('holds at most 30 minutes, drops the oldest, and marks the gap', async () => {
    ipc.mockRejectedValue('[disk_full] no space');
    // Repeat one shared second: 31 real minutes would only slow the test.
    const second = new Int16Array(RATE).fill(7);
    for (let i = 0; i < 31 * 60; i++) recorder['persistPending'].push(second);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(last()).toMatchObject({ unsavedSec: 1800, lostSec: 60 });
    ipc.mockReset();
    ipc.mockResolvedValue({ bytes: 0, filled_samples: 0 });
    ipc.mockResolvedValueOnce({ bytes: 0, filled_samples: 60 * RATE });
    recorder['persistPending'].splice(5); // The rest adds nothing here.
    await vi.advanceTimersByTimeAsync(5_000);
    // Later audio stays at its own time; the missing minute is silence.
    expect(writes()[0].startSample).toBe(60 * RATE);
    expect(last()).toMatchObject({ problem: null, lostSec: 60 });
  });

  it('counts audio that vanished with the file as lost', async () => {
    speak(0, 5);
    await vi.advanceTimersByTimeAsync(5_000);
    ipc.mockResolvedValue({ bytes: 0, filled_samples: 5 * RATE });
    speak(5, 1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(recorder.getPersistenceStatus()).toMatchObject({ diskSec: 6, lostSec: 5 });
  });

  it('reports a write that never comes back', async () => {
    let finish!: (value: null) => void;
    ipc.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    speak(0, 5);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(last()?.problem).toBe('stalled');
    finish(null);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(last()?.problem).toBeNull();
  });

  it('saves the disk part and the memory part to another place, keeping both', async () => {
    speak(0, 5);
    await vi.advanceTimersByTimeAsync(5_000);
    ipc.mockRejectedValue('[read_only] no');
    speak(5, 12);
    await expect(recorder.finalizeToDisk('final.wav')).rejects.toThrow('尚未完整寫入');
    ipc.mockReset();
    ipc.mockImplementation(async cmd => (cmd === 'begin_recording_copy' ? 5 * RATE : null));
    await expect(recorder.copyTo('/elsewhere/a.wav')).resolves.toBe(0);
    const [begin, first, second, finish] = ipc.mock.calls;
    expect(begin).toEqual(['begin_recording_copy', {
      lectureId: 'lec', destPath: '/elsewhere/a.wav', diskSamples: 5 * RATE, sampleRate: RATE,
    }]);
    expect((first[1] as { data: number[] }).data).toHaveLength(10 * RATE);
    expect((second[1] as { data: number[] }).data).toHaveLength(2 * RATE);
    expect(finish[0]).toBe('finish_recording_copy');
    expect(recorder.getPersistenceStatus()).toMatchObject({ diskSec: 5, unsavedSec: 12 });
  });

  it('says how much the copy is missing when the folder cannot be read', async () => {
    speak(0, 5);
    await vi.advanceTimersByTimeAsync(5_000);
    speak(5, 1);
    ipc.mockImplementation(async cmd => (cmd === 'begin_recording_copy' ? 0 : null));
    await expect(recorder.copyTo('/elsewhere/a.wav')).resolves.toBe(5);
  });
});
