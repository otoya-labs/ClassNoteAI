import { invoke } from '@tauri-apps/api/core';
import { authService } from './authService';
import type { Lecture } from '../types';

/**
 * Crash-recovery service for the incremental PCM persistence flow.
 *
 * The Rust backend writes raw audio to `{app_data}/audio/in-progress/{lecture_id}.pcm`
 * every ~5s during a recording (see audioRecorder.enablePersistence).
 * If the app dies before Stop, those files outlive the crash.
 *
 * On launch, App.tsx calls `scan()`. For each entry, it prompts the
 * user to either recover (wrap the .pcm as WAV, mark the lecture
 * 'completed' with a real audio_path) or discard (delete the .pcm,
 * just flip status).
 *
 * Why a dedicated service rather than inlining into App.tsx: keeps the
 * UI flow simple (await + one method call per action), and makes the
 * cross-reference between DB rows and on-disk .pcm files unit-testable
 * without dragging the whole React tree into a test.
 */

export interface OrphanedRecording {
  lectureId: string;
  durationSeconds: number;
  bytes: number;
  sampleRate: number;
  channels: number;
  startedAt: string | null;
  /** Phase 1 of speech-pipeline-v0.6.5 (#52). Number of transcript
   *  segments that were captured to the JSONL sidecar before the crash.
   *  0 means the audio is recoverable but no live caption text was ever
   *  persisted (older builds, or a crash before the first commit). */
  transcriptSegments: number;
}

/** One row of an orphaned transcript JSONL — exact mirror of the Rust
 *  `PersistedTranscriptSegment` struct so the IPC payload is 1:1.
 *  Recovery uses these to rebuild the `subtitles` rows for a recovered
 *  lecture before flipping its status to 'completed'. */
export interface PersistedTranscriptSegment {
  id: string;
  timestamp: number;
  text_en: string;
  text_zh?: string;
  type: 'rough' | 'fine';
  speaker_role?: 'teacher' | 'student' | 'unknown';
  speaker_id?: string;
}

export interface OrphanedLecture {
  id: string;
  title: string;
  date: string;
  courseId: string;
  createdAt?: string;
  finalizedWav?: {
    path: string;
    duration_seconds: number;
    bytes: number;
    sample_rate: number;
    channels: number;
  };
}

/** Only offer files matched to a recording owned by the current user. */
export interface RecoverableSession extends OrphanedRecording {
  lecture: OrphanedLecture;
  finalizedPath?: string;
}

class RecordingRecoveryService {
  /** Scan disk + DB for everything in need of attention. The three
   *  buckets are mutually exclusive. */
  async scan(): Promise<{
    recoverable: RecoverableSession[];
    pcmOrphansWithoutLecture: OrphanedRecording[];
    lectureOrphansWithoutPcm: OrphanedLecture[];
  }> {
    // Reconciliation can change lecture status. A failed scan must never
    // be interpreted as an empty directory or a database with no rows.
    const [pcmRaw, lectureRaw] = await Promise.all([
      invoke<Array<{
        lecture_id: string;
        duration_seconds: number;
        bytes: number;
        sample_rate: number;
        channels: number;
        started_at: string | null;
        transcript_segments?: number;
      }>>('find_orphaned_recordings'),
      invoke<Array<{ id: string; title: string; date: string; course_id: string;
        created_at?: string; finalized_wav?: OrphanedLecture['finalizedWav'] }>>(
        'list_orphaned_recording_lectures',
        {
          // cp75.7: scope orphan list to the current user so we don't
          // surface another account's mid-crash recording as a recovery
          // candidate (would attach the recording to whoever clicks).
          userId: authService.getUser()?.username || 'default_user',
        },
      ),
    ]);

    const pcmById = new Map<string, OrphanedRecording>();
    for (const p of pcmRaw) {
      pcmById.set(p.lecture_id, {
        lectureId: p.lecture_id,
        durationSeconds: p.duration_seconds,
        bytes: p.bytes,
        sampleRate: p.sample_rate,
        channels: p.channels,
        startedAt: p.started_at,
        transcriptSegments: p.transcript_segments ?? 0,
      });
    }

    const lectureById = new Map<string, OrphanedLecture>();
    for (const l of lectureRaw) {
      lectureById.set(l.id, {
        id: l.id,
        title: l.title,
        date: l.date,
        courseId: l.course_id,
        createdAt: l.created_at,
        finalizedWav: l.finalized_wav,
      });
    }

    const recoverable: RecoverableSession[] = [];
    const pcmOrphansWithoutLecture: OrphanedRecording[] = [];
    const lectureOrphansWithoutPcm: OrphanedLecture[] = [];

    for (const [id, pcm] of pcmById) {
      const lec = lectureById.get(id);
      if (lec) {
        recoverable.push({ ...pcm, lecture: lec });
      } else {
        pcmOrphansWithoutLecture.push(pcm);
      }
    }
    for (const [id, lec] of lectureById) {
      if (pcmById.has(id)) continue;
      const wav = lec.finalizedWav;
      if (!wav) {
        lectureOrphansWithoutPcm.push(lec);
        continue;
      }
      recoverable.push({
        lecture: lec,
        lectureId: id,
        finalizedPath: wav.path,
        durationSeconds: Math.round(wav.duration_seconds),
        sampleRate: wav.sample_rate,
        channels: wav.channels,
        bytes: wav.bytes,
        startedAt: lec.createdAt ?? null,
        transcriptSegments: 0,
      });
    }

    return { recoverable, pcmOrphansWithoutLecture, lectureOrphansWithoutPcm };
  }

  // Native finalization consumes the PCM. Retain the WAV path across a
  // failed SQLite write so Retry can finish saving without rewrapping it.
  private readonly pendingWavs = new Map<string, string>();

  async recover(lectureId: string, durationSeconds?: number, finalizedPath?: string): Promise<string> {
    const userId = authService.getUser()?.username || 'default_user';
    const lecture = await invoke<Lecture | null>('get_lecture', { id: lectureId });
    if (!lecture || lecture.is_deleted || lecture.status !== 'recording') {
      throw new Error('找不到待復原的課堂，已保留錄音檔。');
    }

    // Import before finalizing. A failed read or save leaves both the PCM
    // and transcript in place for another attempt.
    const { lastTimestamp } = await this.importTranscript(lectureId, userId);
    const key = JSON.stringify([userId, lectureId]);
    let finalPath = finalizedPath ?? this.pendingWavs.get(key);
    if (!finalPath) {
      const audioDir = await invoke<string>('get_audio_dir');
      const sep = audioDir.includes('\\') ? '\\' : '/';
      finalPath = `${audioDir}${sep}lecture_${lectureId}_${Date.now()}.wav`;
      await invoke('finalize_recording', { lectureId, finalPath });
      this.pendingWavs.set(key, finalPath);
    }

    // A transcript can end well before the audio. Older callers without
    // PCM metadata can still fall back to a relative subtitle timestamp.
    const duration = durationSeconds ?? (lastTimestamp < 1e9 ? lastTimestamp : lecture.duration);
    await invoke('save_lecture', {
      lecture: {
        ...lecture,
        audio_path: finalPath,
        duration: Math.max(0, Math.round(duration)),
        status: 'completed',
        is_deleted: false,
      },
      userId,
    });
    this.pendingWavs.delete(key);

    try {
      await invoke('discard_orphaned_transcript', { lectureId });
    } catch (err) {
      console.warn(`[recovery] transcript cleanup failed for ${lectureId}:`, err);
    }
    return finalPath;
  }

  private async importTranscript(lectureId: string, userId: string) {
    // Rust returns [] for a missing sidecar. IPC errors must propagate
    // instead of being interpreted as an empty transcript and deleted.
    const segments = await invoke<PersistedTranscriptSegment[]>(
      'read_orphaned_transcript', { lectureId },
    );
    if (!Array.isArray(segments)) throw new Error('無法讀取待復原的字幕。');
    if (!segments.length) return { count: 0, lastTimestamp: 0 };

    // A later translation replaces the earlier rough entry with the same ID.
    const dedup = new Map(segments.map(seg => [seg.id, seg]));
    const createdAt = new Date().toISOString();
    const subtitles = Array.from(dedup.values(), seg => ({
      id: seg.id,
      lecture_id: lectureId,
      timestamp: seg.timestamp,
      text_en: seg.text_en,
      text_zh: seg.text_zh ?? null,
      type: seg.type,
      speaker_role: seg.speaker_role ?? 'unknown',
      speaker_id: seg.speaker_id,
      created_at: createdAt,
    }));
    // Captions already in the database were saved after recording ended, when
    // only the audio failed. They are complete; the sidecar may lack the
    // translations and refinements, and saving it would replace whole rows.
    const saved = await invoke<Array<{ id: string }> | null>('get_subtitles', { lectureId });
    const savedIds = new Set((saved ?? []).map(row => row.id));
    const missing = subtitles.filter(row => !savedIds.has(row.id));
    if (missing.length > 0) await invoke('save_subtitles', { subtitles: missing, userId });
    const lastTimestamp = subtitles.reduce((max, s) => Math.max(max, s.timestamp), 0);
    return { count: subtitles.length, lastTimestamp };
  }

  async recoverTranscript(lectureId: string): Promise<number> {
    const userId = authService.getUser()?.username || 'default_user';
    const { count } = await this.importTranscript(lectureId, userId);
    return count;
  }

  /** Delete the .pcm + meta sidecar without wrapping. Also flips the
   *  lecture row to 'completed' so the user isn't prompted again. */
  async discard(lectureId: string, hasPcm: boolean): Promise<void> {
    if (hasPcm) {
      await invoke('discard_orphaned_recording', { lectureId });
    }
    // cp75.34 — userId for the now-gated update_lecture_status.
    const userId = authService.getUser()?.username || 'default_user';
    await invoke('update_lecture_status', { id: lectureId, status: 'completed', userId });
  }

}

export const recordingRecoveryService = new RecordingRecoveryService();
