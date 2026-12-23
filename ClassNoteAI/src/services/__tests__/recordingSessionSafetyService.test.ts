import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_RECORDING_HOUR_OPTIONS,
  deriveRecordingSafetyDecision,
  recordingSessionSafetyService,
  resolveMaxRecordingHours,
  type RecordingSafetyConfig,
  type RecordingSafetyState,
} from '../recordingSessionSafetyService';
import { subtitleStream } from '../streaming/subtitleStream';

const baseState: RecordingSafetyState = {
  startedAtMs: 0,
  lastSpeechAtMs: 0,
  silenceGraceUntilMs: null,
  stopRequested: false,
};

const config = {
  hardMaxMs: 1000,
  longSilenceMs: 300,
  silenceGraceMs: 100,
};

describe('deriveRecordingSafetyDecision', () => {
  it('requests a hard stop when the duration cap is reached', () => {
    const decision = deriveRecordingSafetyDecision(baseState, 1000, config);
    expect(decision.stopReason).toBe('hard_duration_cap');
    expect(decision.nextState.stopRequested).toBe(true);
  });

  it('warns once when long silence starts, then waits for the grace window', () => {
    const first = deriveRecordingSafetyDecision(baseState, 300, config);
    expect(first.warnLongSilence).toBe(true);
    expect(first.stopReason).toBeNull();
    expect(first.nextState.silenceGraceUntilMs).toBe(400);

    const second = deriveRecordingSafetyDecision(first.nextState, 350, config);
    expect(second.warnLongSilence).toBe(false);
    expect(second.stopReason).toBeNull();
  });

  it('requests stop when silence remains past the grace window', () => {
    const warned = {
      ...baseState,
      silenceGraceUntilMs: 400,
    };
    const decision = deriveRecordingSafetyDecision(warned, 401, config);
    expect(decision.stopReason).toBe('long_silence');
    expect(decision.nextState.stopRequested).toBe(true);
  });

  it('clears pending silence grace after speech activity updates lastSpeechAt', () => {
    const state = {
      ...baseState,
      lastSpeechAtMs: 390,
      silenceGraceUntilMs: 400,
    };
    const decision = deriveRecordingSafetyDecision(state, 410, config);
    expect(decision.stopReason).toBeNull();
    expect(decision.nextState.silenceGraceUntilMs).toBeNull();
  });
});

describe('deriveRecordingSafetyDecision · 上限前提醒', () => {
  const withWarn = { ...config, hardMaxWarnBeforeMs: 200 };

  it('warns once shortly before the cap, then stops at the cap', () => {
    const quiet = { ...baseState, lastSpeechAtMs: 790 };
    const early = deriveRecordingSafetyDecision(quiet, 799, withWarn);
    expect(early.warnHardCapSoon).toBe(false);

    const soon = deriveRecordingSafetyDecision(quiet, 800, withWarn);
    expect(soon.warnHardCapSoon).toBe(true);
    expect(soon.nextState.hardCapWarned).toBe(true);

    const again = deriveRecordingSafetyDecision({ ...soon.nextState, lastSpeechAtMs: 890 }, 900, withWarn);
    expect(again.warnHardCapSoon).toBe(false);
    expect(again.stopReason).toBeNull();

    const cap = deriveRecordingSafetyDecision({ ...again.nextState, lastSpeechAtMs: 990 }, 1000, withWarn);
    expect(cap.stopReason).toBe('hard_duration_cap');
  });
});

describe('resolveMaxRecordingHours', () => {
  it('falls back to 4 hours for missing or unsupported values', () => {
    expect(resolveMaxRecordingHours(undefined)).toBe(4);
    expect(resolveMaxRecordingHours(0)).toBe(4);
    expect(resolveMaxRecordingHours(99)).toBe(4);
    expect(resolveMaxRecordingHours('6')).toBe(4);
  });

  it('accepts every option offered in settings', () => {
    for (const hours of MAX_RECORDING_HOUR_OPTIONS) {
      expect(resolveMaxRecordingHours(hours)).toBe(hours);
    }
  });
});

describe('recordingSessionSafetyService（計時器）', () => {
  const MIN = 60_000;
  const HOUR = 60 * MIN;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T09:00:00Z'));
  });

  afterEach(() => {
    recordingSessionSafetyService.stop();
    vi.useRealTimers();
  });

  function start(config: Partial<RecordingSafetyConfig> = {}) {
    const calls = {
      stop: vi.fn(),
      warn: vi.fn(),
      cleared: vi.fn(),
      capSoon: vi.fn(),
    };
    recordingSessionSafetyService.start({
      config,
      onStop: calls.stop,
      onLongSilenceWarning: calls.warn,
      onLongSilenceCleared: calls.cleared,
      onHardCapSoon: calls.capSoon,
    });
    return calls;
  }

  const speak = () =>
    subtitleStream.emit({ kind: 'partial_text', sessionId: 's', text: 'hello', audioEndSec: 1 });

  it('30 分鐘沒人聲先詢問，60 秒沒回應才自動結束', () => {
    const calls = start();

    vi.advanceTimersByTime(30 * MIN - 1000);
    expect(calls.warn).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1000);
    expect(calls.warn).toHaveBeenCalledTimes(1);
    expect(calls.warn.mock.calls[0][0]).toBe(Date.now() + 60_000);
    expect(calls.stop).not.toHaveBeenCalled();

    vi.advanceTimersByTime(59_000);
    expect(calls.stop).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1000);
    expect(calls.stop).toHaveBeenCalledTimes(1);
    expect(calls.stop).toHaveBeenCalledWith('long_silence');

    // 已要求結束後不再重複觸發。
    vi.advanceTimersByTime(10 * MIN);
    expect(calls.stop).toHaveBeenCalledTimes(1);
  });

  it('按「繼續錄音」收起詢問，並重新算 30 分鐘', () => {
    const calls = start();
    vi.advanceTimersByTime(30 * MIN);
    expect(calls.warn).toHaveBeenCalledTimes(1);

    recordingSessionSafetyService.keepRecording();
    expect(calls.cleared).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(30 * MIN - 1000);
    expect(calls.stop).not.toHaveBeenCalled();
    expect(calls.warn).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1000);
    expect(calls.warn).toHaveBeenCalledTimes(2);
  });

  it('倒數期間又有人聲就收起詢問，不結束', () => {
    const calls = start();
    vi.advanceTimersByTime(30 * MIN + 30_000);
    expect(calls.warn).toHaveBeenCalledTimes(1);

    speak();
    expect(calls.cleared).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(5 * MIN);
    expect(calls.stop).not.toHaveBeenCalled();
  });

  it('有人在講話就不會因為靜音結束', () => {
    const calls = start();
    for (let i = 0; i < 12; i += 1) {
      vi.advanceTimersByTime(10 * MIN);
      speak();
    }
    expect(calls.warn).not.toHaveBeenCalled();
    expect(calls.stop).not.toHaveBeenCalled();
  });

  it('到時數上限前 10 分鐘提醒一次，到上限自動結束', () => {
    const calls = start({ hardMaxMs: HOUR });
    for (let i = 0; i < 5; i += 1) {
      vi.advanceTimersByTime(10 * MIN - (i === 4 ? 1000 : 0));
      speak();
    }
    expect(calls.capSoon).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1000);
    expect(calls.capSoon).toHaveBeenCalledTimes(1);
    expect(calls.capSoon.mock.calls[0][0]).toBe(10 * MIN);

    vi.advanceTimersByTime(5 * MIN);
    speak();
    vi.advanceTimersByTime(5 * MIN - 1000);
    expect(calls.stop).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1000);
    expect(calls.stop).toHaveBeenCalledWith('hard_duration_cap');
    expect(calls.capSoon).toHaveBeenCalledTimes(1);
  });

  it('暫停的時間不算進上限，也不算靜音', () => {
    const calls = start({ hardMaxMs: HOUR, hardMaxWarnBeforeMs: 0 });

    vi.advanceTimersByTime(20 * MIN);
    speak();
    recordingSessionSafetyService.pause();

    // 暫停兩小時：遠超過上限與靜音門檻，但都不該觸發。
    vi.advanceTimersByTime(2 * HOUR);
    expect(calls.warn).not.toHaveBeenCalled();
    expect(calls.stop).not.toHaveBeenCalled();

    recordingSessionSafetyService.resume();
    vi.advanceTimersByTime(20 * MIN);
    speak();
    vi.advanceTimersByTime(20 * MIN - 1000);
    // 實際錄了 59 分 59 秒。
    expect(calls.stop).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1000);
    expect(calls.stop).toHaveBeenCalledWith('hard_duration_cap');
    expect(calls.warn).not.toHaveBeenCalled();
  });

  it('詢問開著時暫停會收起詢問', () => {
    const calls = start();
    vi.advanceTimersByTime(30 * MIN);
    expect(calls.warn).toHaveBeenCalledTimes(1);

    recordingSessionSafetyService.pause();
    expect(calls.cleared).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(HOUR);
    expect(calls.stop).not.toHaveBeenCalled();
  });

  it('結束錄音後計時器停掉，不會再觸發', () => {
    const calls = start({ hardMaxMs: HOUR });
    vi.advanceTimersByTime(10 * MIN);
    recordingSessionSafetyService.stop();
    vi.advanceTimersByTime(5 * HOUR);
    expect(calls.stop).not.toHaveBeenCalled();
    expect(calls.warn).not.toHaveBeenCalled();
  });
});
