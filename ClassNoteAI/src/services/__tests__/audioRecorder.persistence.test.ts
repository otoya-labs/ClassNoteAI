import { invoke } from '@tauri-apps/api/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AudioRecorder } from '../audioRecorder';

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

  it('does not report success after persistence has given up', async () => {
    recorder.enablePersistence('lec');
    queue(42);
    for (let i = 0; i < 5; i++) {
      ipc.mockRejectedValueOnce(new Error('disk full'));
      await recorder.flushPersistenceNow();
    }
    await expect(recorder.finalizeToDisk('final.wav')).rejects.toThrow('尚未完整寫入');
    expect(ipc.mock.calls.some(([cmd]) => cmd === 'finalize_recording')).toBe(false);
  });
});
