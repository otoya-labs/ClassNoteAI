/**
 * Phase 1 of speech-pipeline-v0.6.5 (#52). The transcript-JSONL
 * recovery path must satisfy three invariants:
 *
 *   1. recoverTranscript imports every well-formed segment into
 *      sqlite, not just one or some.
 *   2. recover() always imports the transcript BEFORE finalizing
 *      the audio, so a finalize failure leaves the JSONL on disk
 *      for a retry next launch.
 *   3. When the same segment id appears twice (rough-only line
 *      followed by rough+text_zh line), the LATER entry wins —
 *      that is the version with the translation.
 *
 * The Tauri IPC is mocked so we can drive the contract end-to-end
 * without spinning up the Rust runtime.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { setMockInvokeResult, clearMockInvokeResults } from '../../test/setup';
import { invoke } from '@tauri-apps/api/core';
import { recordingRecoveryService } from '../recordingRecoveryService';

beforeEach(() => {
  clearMockInvokeResults();
  vi.clearAllMocks();
});

describe('recordingRecoveryService.recoverTranscript', () => {
  it('returns 0 when no JSONL sidecar exists', async () => {
    setMockInvokeResult('read_orphaned_transcript', []);
    const n = await recordingRecoveryService.recoverTranscript('lec-empty');
    expect(n).toBe(0);
    // No segments → no save call.
    const saveCall = vi
      .mocked(invoke)
      .mock.calls.find(([cmd]) => cmd === 'save_subtitles');
    expect(saveCall).toBeUndefined();
  });

  it('does not replace captions that were saved when only the audio failed', async () => {
    setMockInvokeResult('read_orphaned_transcript', [
      { id: 'a', timestamp: 1, text_en: 'hello', type: 'rough' },
      { id: 'b', timestamp: 2, text_en: 'world', type: 'rough' },
    ]);
    setMockInvokeResult('get_subtitles', [{ id: 'a', text_en: 'hello', text_zh: '你好' }]);
    expect(await recordingRecoveryService.recoverTranscript('lec')).toBe(2);
    const saves = vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'save_subtitles');
    expect(saves).toHaveLength(1);
    expect((saves[0][1] as { subtitles: { id: string }[] }).subtitles.map(s => s.id)).toEqual(['b']);
  });

  it('imports every well-formed segment into sqlite via save_subtitles', async () => {
    setMockInvokeResult('read_orphaned_transcript', [
      {
        id: 'a',
        timestamp: 1.0,
        text_en: 'hello',
        text_zh: null,
        type: 'rough',
        speaker_role: 'teacher',
        speaker_id: 'speaker-0',
      },
      { id: 'b', timestamp: 2.0, text_en: 'world', text_zh: '世界', type: 'rough' },
      { id: 'c', timestamp: 3.0, text_en: 'goodbye', text_zh: null, type: 'rough' },
    ]);
    setMockInvokeResult('save_subtitles', undefined);

    const n = await recordingRecoveryService.recoverTranscript('lec-3');
    expect(n).toBe(3);

    const saveCall = vi
      .mocked(invoke)
      .mock.calls.find(([cmd]) => cmd === 'save_subtitles');
    expect(saveCall).toBeDefined();
    const subtitles = (saveCall![1] as {
      subtitles: Array<{
        id: string;
        speaker_role?: string;
        speaker_id?: string;
      }>;
    }).subtitles;
    expect(subtitles).toHaveLength(3);
    expect(subtitles[0].speaker_role).toBe('teacher');
    expect(subtitles[0].speaker_id).toBe('speaker-0');
    expect(subtitles[1].speaker_role).toBe('unknown');
  });

  it('dedupes by id and keeps the latest entry (with translation populated)', async () => {
    // First the rough-only commit, then the rough+text_zh upgrade —
    // common when translation completes between two sqlite flushes.
    setMockInvokeResult('read_orphaned_transcript', [
      { id: 'dup', timestamp: 1.0, text_en: 'hi', text_zh: null, type: 'rough' },
      { id: 'dup', timestamp: 1.0, text_en: 'hi', text_zh: '嗨', type: 'rough' },
    ]);
    setMockInvokeResult('save_subtitles', undefined);

    const n = await recordingRecoveryService.recoverTranscript('lec-dup');
    expect(n).toBe(1);

    const saveCall = vi
      .mocked(invoke)
      .mock.calls.find(([cmd]) => cmd === 'save_subtitles');
    const subtitles = (saveCall![1] as {
      subtitles: Array<{ id: string; text_zh: string | null }>;
    }).subtitles;
    expect(subtitles).toHaveLength(1);
    expect(subtitles[0].text_zh).toBe('嗨');
  });

  it('propagates transcript read errors', async () => {
    setMockInvokeResult('read_orphaned_transcript', new Error('rust threw'));
    await expect(recordingRecoveryService.recoverTranscript('lec-err')).rejects.toThrow('rust threw');
  });
});

describe('recordingRecoveryService.recover (full flow)', () => {
  beforeEach(() => {
    setMockInvokeResult('get_lecture', {
      id: 'lec-flow', title: 'Recovered', status: 'recording', duration: 0, is_deleted: false,
    });
    setMockInvokeResult('get_audio_dir', '/tmp/audio');
    setMockInvokeResult('read_orphaned_transcript', [
      { id: 'b', timestamp: 42.7, text_en: 'later', type: 'rough', speaker_role: 'teacher' },
      { id: 'a', timestamp: 0.5, text_en: 'first', type: 'rough' },
    ]);
  });

  it('imports subtitles before WAV conversion and deletes the sidecar only after saving the lecture', async () => {
    const path = await recordingRecoveryService.recover('lec-flow', 90);
    expect(vi.mocked(invoke).mock.calls.map(([cmd]) => cmd)).toEqual([
      // get_subtitles is a read: captions already in the database must survive.
      'get_lecture', 'read_orphaned_transcript', 'get_subtitles', 'save_subtitles', 'get_audio_dir',
      'finalize_recording', 'save_lecture', 'discard_orphaned_transcript',
    ]);
    expect(invoke).toHaveBeenCalledWith('save_subtitles', expect.objectContaining({
      subtitles: expect.arrayContaining([expect.objectContaining({
        id: 'b', speaker_role: 'teacher', created_at: expect.any(String),
      })]),
    }));
    expect(invoke).toHaveBeenCalledWith('save_lecture', expect.objectContaining({
      lecture: expect.objectContaining({ id: 'lec-flow', duration: 90, audio_path: path, status: 'completed' }),
    }));
  });

  it('uses the last relative subtitle timestamp if PCM duration was not supplied', async () => {
    await recordingRecoveryService.recover('lec-flow');
    expect(invoke).toHaveBeenCalledWith('save_lecture', expect.objectContaining({
      lecture: expect.objectContaining({ duration: 43 }),
    }));
  });

  it('does not discard JSONL or complete the lecture if WAV finalization fails', async () => {
    setMockInvokeResult('finalize_recording', new Error('disk full'));
    await expect(recordingRecoveryService.recover('lec-flow')).rejects.toThrow('disk full');
    const calls = vi.mocked(invoke).mock.calls.map(([cmd]) => cmd);
    expect(calls).not.toContain('discard_orphaned_transcript');
    expect(calls).not.toContain('save_lecture');
  });
});

// ─── cp75.22 · recovery transcript idempotency contract ─────────────────
//
// Audit 3.4: recoverTranscript() + finalize_recording is not atomic.
// If finalize_recording fails after recoverTranscript imported N rows,
// the user retries on next launch and recoverTranscript imports the
// same N rows again. Without idempotency that would double-write the
// transcript.
//
// The idempotency guard lives in the Rust side: `save_subtitles` uses
// `INSERT OR REPLACE` keyed on `subtitle.id` (see
// src-tauri/src/storage/database.rs::save_subtitle line ~1320). The
// PersistedTranscriptSegment carries a stable `id` from the JSONL
// sidecar, so the same id flows through both first-attempt and retry,
// and the upsert wipes the duplicate.
//
// These tests pin that contract from the JS side: the SAME segment ids
// must be passed on retry (no fresh-uuid generation in
// recoverTranscript), and a retry must NOT add any rows at the
// JS-visible row count level. If anyone ever swaps the id derivation
// for `crypto.randomUUID()` or similar these tests will catch it.

describe('cp75.22 · recoverTranscript idempotency on retry', () => {
  it('passes JSONL segment ids through unchanged (no fresh uuid generation)', async () => {
    vi.mocked(invoke).mockImplementation((cmd) => {
      if (cmd === 'read_orphaned_transcript') {
        return Promise.resolve([
          { id: 'jsonl-id-1', timestamp: 1.0, text_en: 'a', text_zh: null, type: 'rough' },
          { id: 'jsonl-id-2', timestamp: 2.0, text_en: 'b', text_zh: null, type: 'rough' },
        ] as unknown);
      }
      if (cmd === 'save_subtitles') return Promise.resolve(undefined);
      return Promise.resolve(undefined);
    });

    await recordingRecoveryService.recoverTranscript('lec-stable-ids');

    const saveCall = vi
      .mocked(invoke)
      .mock.calls.find(([cmd]) => cmd === 'save_subtitles');
    const subtitles = (saveCall![1] as {
      subtitles: Array<{ id: string }>;
    }).subtitles;
    // The IDs we hand to save_subtitles MUST match the JSONL ids 1:1.
    // Retry will read the same JSONL → same ids → INSERT OR REPLACE
    // silently dedupes on the Rust side.
    expect(subtitles.map((s) => s.id)).toEqual(['jsonl-id-1', 'jsonl-id-2']);
  });

  it('retry after finalize failure passes the SAME ids again (so Rust upsert dedupes)', async () => {
    // First attempt: read JSONL, save_subtitles succeeds, finalize fails.
    let readCount = 0;
    let saveCount = 0;
    const seenIdsPerSave: string[][] = [];
    vi.mocked(invoke).mockImplementation((cmd, args) => {
      if (cmd === 'get_lecture') return Promise.resolve({ id: 'lec-retry', status: 'recording' });
      if (cmd === 'get_audio_dir') return Promise.resolve('/tmp/audio');
      if (cmd === 'read_orphaned_transcript') {
        readCount++;
        return Promise.resolve([
          { id: 'jsonl-id-1', timestamp: 1.0, text_en: 'a', text_zh: null, type: 'rough' },
          { id: 'jsonl-id-2', timestamp: 2.0, text_en: 'b', text_zh: null, type: 'rough' },
        ] as unknown);
      }
      if (cmd === 'save_subtitles') {
        saveCount++;
        const ids = (args as { subtitles: Array<{ id: string }> }).subtitles.map(
          (s) => s.id,
        );
        seenIdsPerSave.push(ids);
        return Promise.resolve(undefined);
      }
      if (cmd === 'finalize_recording') {
        // Fail on the first attempt, succeed on the second.
        if (saveCount === 1) return Promise.reject(new Error('disk full'));
        return Promise.resolve(0);
      }
      return Promise.resolve(undefined);
    });

    // Attempt 1 — finalize blows up; recover() rejects.
    await expect(recordingRecoveryService.recover('lec-retry')).rejects.toThrow();

    // Attempt 2 — same lecture, retried. Both reads happened; both
    // save_subtitles calls happened; AND the ids passed in were
    // identical → Rust's INSERT OR REPLACE silently dedupes.
    await recordingRecoveryService.recover('lec-retry');

    expect(readCount).toBe(2);
    expect(saveCount).toBe(2);
    expect(seenIdsPerSave).toHaveLength(2);
    // The contract: identical id sets between attempts.
    expect(seenIdsPerSave[1]).toEqual(seenIdsPerSave[0]);
    expect(seenIdsPerSave[0]).toEqual(['jsonl-id-1', 'jsonl-id-2']);
  });
});
