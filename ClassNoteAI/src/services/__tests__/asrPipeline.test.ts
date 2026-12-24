// Asr pipeline behavioural tests. The hard one is the tail-loss
// regression — pre-fix, `stop()` tore down its `asr-text` listener
// BEFORE awaiting `asr_end_session`, so the 1-3 word tail the engine
// emits inside its zero-flush phase never reached SentenceAccumulator
// or the subtitle stream. The transcript returned from end_session
// contained those words, but UI consumers reading subtitleStream lost
// them silently. These tests pin the corrected order.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Per-test reset of mocks defined in src/test/setup.ts. We reach into
// the same `invoke` mock the setup file installed.
import { invoke as invokeRaw } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

const invoke = invokeRaw as unknown as ReturnType<typeof vi.fn>;
const listenMock = listen as unknown as ReturnType<typeof vi.fn>;

// Captured listener handlers, by event name, so tests can fire events
// at well-defined moments in the lifecycle.
let handlers: Map<string, (event: { payload: unknown }) => void>;

import { subtitleStream, type SubtitleEvent } from '../streaming/subtitleStream';
import { asrPipeline } from '../streaming/asrPipeline';
import { translationPipeline } from '../streaming/translationPipeline';

let captured: SubtitleEvent[];
let unsubscribe: () => void;

beforeEach(() => {
  captured = [];
  unsubscribe = subtitleStream.subscribe((e) => captured.push(e));
  handlers = new Map();

  // Wire `listen()` to record the test-side handler, so we can fire
  // events on demand. Returns an unlisten function that drops the
  // handler from the map.
  listenMock.mockImplementation((eventName: string, handler: (e: { payload: unknown }) => void) => {
    handlers.set(eventName, handler);
    return Promise.resolve(() => {
      handlers.delete(eventName);
    });
  });
});

afterEach(async () => {
  // Clean up the pipeline so state doesn't bleed between tests.
  // stop() calls invoke('asr_end_session') which the per-test default
  // mock resolves to "" — fine.
  try {
    await asrPipeline.stop();
  } catch {
    /* ignore — some tests intentionally leave it in a partial state */
  }
  unsubscribe();
  vi.restoreAllMocks();
});

function fireAsrText(payload: {
  session_id: string;
  delta: string;
  audio_end_sec: number;
  transcript?: string;
}): void {
  const handler = handlers.get('asr-text');
  if (!handler) {
    throw new Error("listener for 'asr-text' is not attached — start() must run first");
  }
  handler({ payload });
}

describe('asrPipeline.start → onText → subtitleStream', () => {
  it('emits a sentence_committed event after a full sentence accumulates', async () => {
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_parakeet_status') {
        return { model_present: true, model_loaded: true, session_active: false };
      }
      return null;
    });

    await asrPipeline.start();
    const sessionId = (asrPipeline as unknown as { sessionId: string }).sessionId;

    // Simulate the engine emitting a 4-word sentence over 1.2 s of audio.
    // Per-word duration ~300 ms; total span 1.2 s ⇒ above MIN_DURATION_MS.
    fireAsrText({ session_id: sessionId, delta: 'We will use', audio_end_sec: 0.9 });
    fireAsrText({ session_id: sessionId, delta: 'gradient descent.', audio_end_sec: 1.2 });

    // Allow microtasks to flush so subscribers see the event.
    await Promise.resolve();

    const committed = captured.filter((e) => e.kind === 'sentence_committed');
    expect(committed.length).toBe(1);
    expect((committed[0] as { textEn: string }).textEn).toContain('gradient descent.');
  });

  it('emits partial_text for buffered ASR text before a sentence boundary commits', async () => {
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_parakeet_status') {
        return { model_present: true, model_loaded: true, session_active: false };
      }
      return null;
    });

    await asrPipeline.start();
    const sessionId = (asrPipeline as unknown as { sessionId: string }).sessionId;

    fireAsrText({ session_id: sessionId, delta: 'this is still buffering', audio_end_sec: 1.2 });
    await Promise.resolve();

    const partial = [...captured].reverse().find((e) => e.kind === 'partial_text');
    expect(partial).toBeDefined();
    expect((partial as { text: string }).text).toBe('this is still buffering');
    expect(captured.filter((e) => e.kind === 'sentence_committed')).toHaveLength(0);
  });

  it('commits stabilized transcript text instead of raw split deltas', async () => {
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_parakeet_status') {
        return { model_present: true, model_loaded: true, session_active: false };
      }
      return null;
    });

    await asrPipeline.start();
    const sessionId = (asrPipeline as unknown as { sessionId: string }).sessionId;

    fireAsrText({
      session_id: sessionId,
      delta: 'It is already partly writ',
      transcript: 'It is already partly writ',
      audio_end_sec: 0.9,
    });
    fireAsrText({
      session_id: sessionId,
      delta: 'ten down.',
      transcript: 'It is already partly written down.',
      audio_end_sec: 1.8,
    });

    await Promise.resolve();

    const committed = captured.filter((e) => e.kind === 'sentence_committed');
    expect(committed).toHaveLength(1);
    expect((committed[0] as { textEn: string }).textEn).toBe('It is already partly written down.');
  });

  it('accepts the current per-variant Parakeet status shape', async () => {
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_parakeet_status') {
        return {
          variants: [
            { variant: 'int8', present: true },
            { variant: 'fp32', present: false },
          ],
          loaded_variant: null,
          model_loaded: false,
          session_active: false,
        };
      }
      return null;
    });

    await expect(asrPipeline.start()).resolves.toBeUndefined();
    expect(invoke).toHaveBeenCalledWith('asr_start_session', expect.objectContaining({
      sessionId: expect.any(String),
    }));
  });

  it('ignores asr-text events from a different session id', async () => {
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_parakeet_status') {
        return { model_present: true };
      }
      return null;
    });
    await asrPipeline.start();

    fireAsrText({ session_id: 'some-other-session', delta: 'noise.', audio_end_sec: 1.5 });
    await Promise.resolve();

    expect(captured.filter((e) => e.kind === 'sentence_committed')).toHaveLength(0);
  });
});

describe('pause boundaries inside a lecture', () => {
  it('orders rapid resume after native flush and keeps timestamps on recorded audio', async () => {
    const calls: string[] = [];
    const nativeIds: string[] = [];
    const translate = vi.spyOn(translationPipeline, 'enqueue').mockImplementation(() => {});
    const reset = vi.spyOn(translationPipeline, 'reset');
    const before = 'We need a unique student number';
    const after = 'One student in the first table.';
    let release!: () => void;
    const drain = new Promise<void>(resolve => { release = resolve; });
    invoke.mockImplementation(async (cmd: string, args?: { sessionId: string }) => {
      if (cmd === 'get_parakeet_status') return { model_present: true };
      if (!cmd.startsWith('asr_')) return null;
      const id = args!.sessionId;
      calls.push(cmd);
      if (cmd === 'asr_start_session') nativeIds.push(id);
      if (cmd === 'asr_push_audio') {
        if (id === nativeIds[0]) {
          fireAsrText({ session_id: id, transcript: 'We need a unique', delta: 'We need a unique', audio_end_sec: 0.56 });
        } else {
          // A late callback from the flushed decoder must be ignored.
          fireAsrText({ session_id: nativeIds[0], transcript: 'late stale text.', delta: 'late stale text.', audio_end_sec: 1.12 });
          fireAsrText({ session_id: id, transcript: after, delta: after, audio_end_sec: 1.12 });
        }
      }
      if (cmd === 'asr_end_session') {
        if (id !== nativeIds[0]) return after;
        await drain;
        fireAsrText({ session_id: id, transcript: before, delta: 'student number', audio_end_sec: 1.12 });
        return before;
      }
      return null;
    });
    await asrPipeline.start();
    const first = asrPipeline.pushAudio(new Int16Array(12000));
    const pause = asrPipeline.pause();
    const resumed = asrPipeline.pushAudio(new Int16Array(16000));
    const stopped = asrPipeline.stop();
    await first;
    expect(nativeIds).toHaveLength(1);
    release();
    await Promise.all([pause, resumed, stopped]);
    expect(calls).toEqual([
      'asr_start_session', 'asr_push_audio', 'asr_end_session',
      'asr_start_session', 'asr_push_audio', 'asr_end_session',
    ]);
    expect(nativeIds[0]).not.toBe(nativeIds[1]);
    expect(captured.filter(e => e.kind === 'session_started')).toHaveLength(1);
    expect(captured.filter(e => e.kind === 'session_ended')).toHaveLength(1);
    expect(captured.filter(e => e.kind === 'sentence_committed')).toMatchObject([
      { textEn: before, sessionId: nativeIds[0], audioStartSec: 0, audioEndSec: 0.75 },
      { textEn: after, sessionId: nativeIds[0], audioStartSec: 0.75, audioEndSec: 1.75 },
    ]);
    expect(translate).toHaveBeenCalledTimes(2);
    expect(reset).toHaveBeenCalledTimes(1);
  });

  it('stopping while paused commits the partial once without reopening the decoder', async () => {
    const text = 'Unique number';
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_parakeet_status') return { model_present: true };
      if (cmd === 'asr_end_session') return text;
      return null;
    });
    await asrPipeline.start();
    const id = (asrPipeline as unknown as { sessionId: string }).sessionId;
    fireAsrText({ session_id: id, transcript: text, delta: text, audio_end_sec: 0.56 });
    await Promise.all([asrPipeline.pause(), asrPipeline.stop()]);
    expect(invoke.mock.calls.filter(([cmd]) => cmd === 'asr_start_session')).toHaveLength(1);
    expect(invoke.mock.calls.filter(([cmd]) => cmd === 'asr_end_session')).toHaveLength(1);
    expect(captured.filter(e => e.kind === 'sentence_committed')).toMatchObject([{ textEn: text }]);
    expect(captured.filter(e => e.kind === 'partial_text').pop()).toMatchObject({ text: '' });
  });
});

describe('暫停再續錄的時間軸（長時間錄音）', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('暫停兩次（其中一次很久），字幕時間仍接在已錄音訊上，不含暫停的時間', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T09:00:00Z'));
    vi.spyOn(translationPipeline, 'enqueue').mockImplementation(() => {});

    const sentences = [
      'First part of the lecture ends here.',
      'Second part continues after a short break.',
      'Third part continues after a very long break.',
    ];
    const nativeIds: string[] = [];
    invoke.mockImplementation(async (cmd: string, args?: { sessionId: string }) => {
      if (cmd === 'get_parakeet_status') return { model_present: true };
      if (cmd === 'asr_start_session') nativeIds.push(args!.sessionId);
      // 每個解碼器的時鐘都從 0 起算；結束時回傳這一段的全文。
      if (cmd === 'asr_end_session') return sentences[nativeIds.indexOf(args!.sessionId)];
      return null;
    });

    const SEC = 16000;
    await asrPipeline.start();

    // 第一段：錄 60 秒 → 暫停 30 秒。
    await asrPipeline.pushAudio(new Int16Array(60 * SEC));
    await asrPipeline.pause();
    vi.setSystemTime(Date.now() + 30_000);

    // 第二段：錄 120 秒 → 暫停 45 分鐘。
    await asrPipeline.pushAudio(new Int16Array(120 * SEC));
    await asrPipeline.pause();
    vi.setSystemTime(Date.now() + 45 * 60_000);

    // 第三段：錄 30 秒 → 結束。
    await asrPipeline.pushAudio(new Int16Array(30 * SEC));
    await asrPipeline.stop();

    // 每次續錄都開新的解碼器，但整堂課只有一個字幕串流。
    expect(nativeIds).toHaveLength(3);
    expect(new Set(nativeIds).size).toBe(3);
    expect(captured.filter(e => e.kind === 'session_started')).toHaveLength(1);
    expect(captured.filter(e => e.kind === 'session_ended')).toHaveLength(1);

    const committed = captured.filter(e => e.kind === 'sentence_committed');
    expect(committed).toMatchObject([
      { textEn: sentences[0], audioStartSec: 0, audioEndSec: 60 },
      { textEn: sentences[1], audioStartSec: 60, audioEndSec: 180 },
      { textEn: sentences[2], audioStartSec: 180, audioEndSec: 210 },
    ]);
    // 總共只錄了 210 秒；暫停的 45 分 30 秒不該出現在任何字幕時間裡。
    for (const event of committed) {
      if (event.kind === 'sentence_committed') expect(event.audioEndSec).toBeLessThanOrEqual(210);
    }
  });

  it('暫停後沒有新聲音就結束，不會多開解碼器，也不會把時間往後推', async () => {
    vi.spyOn(translationPipeline, 'enqueue').mockImplementation(() => {});
    const starts: string[] = [];
    invoke.mockImplementation(async (cmd: string, args?: { sessionId: string }) => {
      if (cmd === 'get_parakeet_status') return { model_present: true };
      if (cmd === 'asr_start_session') starts.push(args!.sessionId);
      if (cmd === 'asr_end_session') return 'Only one part was recorded today.';
      return null;
    });

    await asrPipeline.start();
    await asrPipeline.pushAudio(new Int16Array(16000 * 10));
    await asrPipeline.pause();
    await asrPipeline.stop();

    expect(starts).toHaveLength(1);
    expect(captured.filter(e => e.kind === 'sentence_committed')).toMatchObject([
      { audioStartSec: 0, audioEndSec: 10 },
    ]);
  });
});

describe('字幕落後偵測（getBacklogSec）', () => {
  it('引擎還沒消化完的音訊算落後；處理完就歸零', async () => {
    const releases: Array<() => void> = [];
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_parakeet_status') return { model_present: true };
      if (cmd === 'asr_push_audio') await new Promise<void>(resolve => releases.push(resolve));
      return null;
    });
    await asrPipeline.start();
    expect(asrPipeline.getBacklogSec()).toBe(0);

    // 引擎卡住時又進來 30 秒的音訊（每塊 5 秒）。
    const pushes = Array.from({ length: 6 }, () => asrPipeline.pushAudio(new Int16Array(16000 * 5)));
    await Promise.resolve();
    expect(asrPipeline.getBacklogSec()).toBe(30);

    // 引擎每消化一塊，落後就少 5 秒。
    for (let done = 1; done <= 6; done += 1) {
      await vi.waitFor(() => expect(releases.length).toBeGreaterThanOrEqual(done));
      releases[done - 1]();
      await pushes[done - 1];
      expect(asrPipeline.getBacklogSec()).toBe(30 - done * 5);
    }
  });

  it('引擎呼叫失敗也不會讓落後秒數卡住不降', async () => {
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_parakeet_status') return { model_present: true };
      if (cmd === 'asr_push_audio') throw new Error('engine busy');
      return null;
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await asrPipeline.start();
    await asrPipeline.pushAudio(new Int16Array(16000 * 20));
    expect(asrPipeline.getBacklogSec()).toBe(0);
  });

  it('新的一堂課從 0 開始算', async () => {
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_parakeet_status') return { model_present: true };
      return null;
    });
    await asrPipeline.start();
    void asrPipeline.pushAudio(new Int16Array(16000 * 12));
    expect(asrPipeline.getBacklogSec()).toBe(12);
    await asrPipeline.stop();
    await asrPipeline.start();
    expect(asrPipeline.getBacklogSec()).toBe(0);
  });
});

describe('一趟來回很慢時，字幕不會越積越多', () => {
  const PIECE = 1365; // 錄音機每約 85 ms 交一塊
  const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

  it('送一趟的期間又進來很多小塊：併成一趟送完，樣本一個不少、順序不變', async () => {
    const sent: number[][] = [];
    let release!: () => void;
    const firstTrip = new Promise<void>(resolve => { release = resolve; });
    invoke.mockImplementation(async (cmd: string, args?: { pcm: number[] }) => {
      if (cmd === 'get_parakeet_status') return { model_present: true };
      if (cmd === 'asr_push_audio') {
        sent.push(args!.pcm);
        if (sent.length === 1) await firstTrip;
      }
      return null;
    });
    await asrPipeline.start();
    const pieces = Array.from({ length: 21 }, (_, i) => new Int16Array(PIECE).fill(i + 1));
    const first = asrPipeline.pushAudio(pieces[0]);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    const rest = pieces.slice(1).map(piece => asrPipeline.pushAudio(piece));
    release();
    await Promise.all([first, ...rest]);

    expect(sent).toHaveLength(2);
    expect(sent.flat()).toEqual(pieces.flatMap(piece => Array.from(piece)));
    expect(asrPipeline.getBacklogSec()).toBe(0);
  });

  it('一趟最多 2 秒的聲音，積壓很多時畫面仍會持續更新', async () => {
    const sizes: number[] = [];
    invoke.mockImplementation(async (cmd: string, args?: { pcm: number[] }) => {
      if (cmd === 'get_parakeet_status') return { model_present: true };
      if (cmd === 'asr_push_audio') sizes.push(args!.pcm.length);
      return null;
    });
    await asrPipeline.start();
    await Promise.all(Array.from({ length: 120 }, () => asrPipeline.pushAudio(new Int16Array(PIECE))));
    expect(Math.max(...sizes)).toBeLessThanOrEqual(32000);
    expect(sizes.reduce((sum, n) => sum + n, 0)).toBe(120 * PIECE);
  });

  it('來回比收音間隔慢好幾倍時，落後維持在一趟左右，不會一直長', async () => {
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_parakeet_status') return { model_present: true };
      if (cmd === 'asr_push_audio') await wait(20);
      return null;
    });
    await asrPipeline.start();
    // 每 2 ms 來一塊、每趟 20 ms。一塊一趟的話，100 塊會剩下約 90 塊沒送。
    for (let i = 0; i < 100; i += 1) {
      void asrPipeline.pushAudio(new Int16Array(PIECE));
      await wait(2);
    }
    expect(asrPipeline.getBacklogSec()).toBeLessThan((PIECE * 50) / 16000);
  });

  it('暫停前後的聲音不會併進同一趟', async () => {
    const log: string[] = [];
    invoke.mockImplementation(async (cmd: string, args?: { pcm: number[] }) => {
      if (cmd === 'get_parakeet_status') return { model_present: true };
      if (cmd === 'asr_push_audio') log.push(`push ${args!.pcm.length}`);
      if (cmd === 'asr_end_session') { log.push('end'); return ''; }
      return null;
    });
    await asrPipeline.start();
    void asrPipeline.pushAudio(new Int16Array(100));
    void asrPipeline.pushAudio(new Int16Array(100));
    void asrPipeline.pause();
    await asrPipeline.pushAudio(new Int16Array(300));
    expect(log).toEqual(['push 200', 'end', 'push 300']);
  });
});

describe('長時間錄音：定期換解碼器，累積全文不會無限變長', () => {
  const sentence = (i: number) =>
    `Sentence number ${i} explains one more idea about operating systems in plain words.`;

  function wire() {
    const starts: string[] = [];
    const ends: string[] = [];
    vi.spyOn(translationPipeline, 'enqueue').mockImplementation(() => {});
    invoke.mockImplementation(async (cmd: string, args?: { sessionId: string }) => {
      if (cmd === 'get_parakeet_status') return { model_present: true };
      if (cmd === 'asr_start_session') starts.push(args!.sessionId);
      if (cmd === 'asr_end_session') {
        ends.push(args!.sessionId);
        return '';
      }
      return null;
    });
    return { starts, ends };
  }

  it('全文超過上限且剛好講完一句時，收掉舊解碼器；下一塊聲音開新的，時間接續', async () => {
    const { starts, ends } = wire();
    await asrPipeline.start();
    const first = starts[0];

    // 模擬連續講課：每句約 80 字，累積到超過 6000 字。
    let transcript = '';
    let pushed = 0;
    for (let i = 1; i <= 90; i += 1) {
      await asrPipeline.pushAudio(new Int16Array(16000 * 5));
      pushed += 5;
      transcript = [transcript, sentence(i)].filter(Boolean).join(' ');
      fireAsrText({ session_id: first, transcript, delta: sentence(i), audio_end_sec: pushed });
      if (ends.length) break;
      await Promise.resolve();
    }
    await vi.waitFor(() => expect(ends).toEqual([first]));
    expect(transcript.length).toBeGreaterThanOrEqual(6000);
    expect(transcript.length).toBeLessThan(6200);
    // 舊解碼器收掉的那一刻，已錄音訊的長度（收尾時會發一個空的即時字幕）。
    const cleared = captured.filter(e => e.kind === 'partial_text' && e.text === '').pop();
    const switchedAt = cleared && cleared.kind === 'partial_text' ? cleared.audioEndSec : -1;
    expect(switchedAt).toBeGreaterThan(0);
    expect(switchedAt).toBeLessThanOrEqual(pushed);

    // 舊解碼器遲到的事件不再處理。
    const before = captured.filter(e => e.kind === 'sentence_committed').length;
    fireAsrText({ session_id: first, transcript: transcript + ' Late text.', delta: 'Late text.', audio_end_sec: pushed });
    expect(captured.filter(e => e.kind === 'sentence_committed')).toHaveLength(before);

    // 下一塊聲音：開新的解碼器，新段的時鐘從 0 起算，但字幕時間接在已錄音訊後面。
    await asrPipeline.pushAudio(new Int16Array(16000 * 5));
    expect(starts).toHaveLength(2);
    expect(ends).toHaveLength(1);
    const second = starts[1];
    expect(second).not.toBe(first);
    fireAsrText({
      session_id: second,
      transcript: 'After the switch the lecture simply continues with a new idea.',
      delta: 'After the switch the lecture simply continues with a new idea.',
      audio_end_sec: 5,
    });
    const committed = captured.filter(e => e.kind === 'sentence_committed');
    const last = committed[committed.length - 1];
    expect(last).toMatchObject({ textEn: 'After the switch the lecture simply continues with a new idea.' });
    if (last.kind === 'sentence_committed') {
      expect(last.audioStartSec).toBe(switchedAt);
      expect(last.audioEndSec).toBe(switchedAt + 5);
    }
    // 整堂課仍是同一個字幕串流。
    expect(captured.filter(e => e.kind === 'session_started')).toHaveLength(1);
    expect(captured.filter(e => e.kind === 'session_ended')).toHaveLength(0);
  });

  it('短的錄音不會換解碼器', async () => {
    const { starts, ends } = wire();
    await asrPipeline.start();
    let transcript = '';
    for (let i = 1; i <= 20; i += 1) {
      await asrPipeline.pushAudio(new Int16Array(16000 * 5));
      transcript = [transcript, sentence(i)].filter(Boolean).join(' ');
      fireAsrText({ session_id: starts[0], transcript, delta: sentence(i), audio_end_sec: i * 5 });
    }
    await Promise.resolve();
    expect(ends).toHaveLength(0);
    expect(starts).toHaveLength(1);
  });
});

describe('asrPipeline.stop — tail-loss regression (#R1)', () => {
  it('keeps the asr-text listener attached across asr_end_session so tail deltas reach the stream', async () => {
    // Wire invoke so that asr_end_session FIRES tail asr-text events
    // *during* its execution, mimicking what the Rust end_session does
    // when it pads the sub-chunk tail and runs the three zero-flushes.
    let sessionId = '';
    invoke.mockImplementation(async (cmd: string, args?: { sessionId?: string }) => {
      if (cmd === 'get_parakeet_status') {
        return { model_present: true };
      }
      if (cmd === 'asr_start_session') {
        sessionId = args!.sessionId!;
        return null;
      }
      if (cmd === 'asr_end_session') {
        // Inside end_session: simulate 2 tail emits before resolving.
        fireAsrText({ session_id: sessionId, delta: 'tail clause one.', audio_end_sec: 5.5 });
        fireAsrText({ session_id: sessionId, delta: 'tail clause two.', audio_end_sec: 6.0 });
        return 'tail clause one. tail clause two.';
      }
      return null;
    });

    await asrPipeline.start();

    // Build up enough audio so the boundary thresholds (≥3 words, ≥800ms)
    // would otherwise have already emitted before stop. We deliberately
    // emit a single short delta first that doesn't trip the boundary,
    // forcing accumulator to hold until the tail emits inside stop().
    fireAsrText({ session_id: sessionId, delta: 'before stop', audio_end_sec: 1.0 });
    await Promise.resolve();

    // No sentence yet — only 2 words, no terminator.
    expect(captured.filter((e) => e.kind === 'sentence_committed')).toHaveLength(0);

    await asrPipeline.stop();

    // After the fix: the tail emits inside end_session reached the
    // listener, fed the accumulator, and produced sentences. Before
    // the fix this assertion failed (committed.length === 0).
    const committed = captured.filter((e) => e.kind === 'sentence_committed');
    expect(committed.length).toBeGreaterThanOrEqual(1);
    const allText = committed
      .map((e) => (e as { textEn: string }).textEn)
      .join(' || ');
    expect(allText).toContain('tail clause one.');
  });

  it('emits session_ended exactly once after stop()', async () => {
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_parakeet_status') return { model_present: true };
      if (cmd === 'asr_end_session') return '';
      return null;
    });

    await asrPipeline.start();
    await asrPipeline.stop();

    const ended = captured.filter((e) => e.kind === 'session_ended');
    expect(ended).toHaveLength(1);
  });

  it('stop() called twice is a no-op the second time', async () => {
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_parakeet_status') return { model_present: true };
      if (cmd === 'asr_end_session') return '';
      return null;
    });
    await asrPipeline.start();
    await asrPipeline.stop();
    await asrPipeline.stop();
    expect(captured.filter((e) => e.kind === 'session_ended')).toHaveLength(1);
  });
});
