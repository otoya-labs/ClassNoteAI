/**
 * What the user sees and keeps when the recording folder refuses writes. The
 * real recorder queue, session service, storage service and dialogs run; only
 * the audio graph, the speech engine and the Tauri commands are faked.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { save } from '@tauri-apps/plugin-dialog';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('../../services/transcriptionService', () => ({
    transcriptionService: {
        detachSubtitleBridge: vi.fn(), setLectureId: vi.fn(), start: vi.fn(async () => undefined),
        stop: vi.fn(async () => undefined), pause: vi.fn(), resume: vi.fn(),
        addAudioChunk: vi.fn(), clear: vi.fn(), setLanguages: vi.fn(),
    },
}));

import { installFakeBackend } from '../../test/fakeBackend';
import { AudioRecorder } from '../../services/audioRecorder';
import { authService } from '../../services/authService';
import { confirmService } from '../../services/confirmService';
import { recoverAudioPath } from '../../services/audioPathService';
import { recordingSessionService } from '../../services/recordingSessionService';
import { savedElsewhere } from '../../services/savedCopyFlag';
import { subtitleService } from '../../services/subtitleService';
import { toastService, type Toast } from '../../services/toastService';
import ConfirmDialog from '../ConfirmDialog';
import RecordingStorageAlert from '../RecordingStorageAlert';

const RATE = 48_000;
let backend: ReturnType<typeof installFakeBackend>;
/** What each command answers instead of its default; a string is an error. */
let disk: Record<string, unknown>;
let commands: string[];
let captions: { id: string }[];
let toasts: Toast[];
let stopToasts: () => void;
let openMic: ReturnType<typeof vi.fn>;

beforeEach(async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    openMic = vi.spyOn(AudioRecorder.prototype, 'openStream').mockResolvedValue(undefined) as typeof openMic;
    vi.spyOn(AudioRecorder.prototype, 'start').mockResolvedValue(undefined);
    vi.spyOn(AudioRecorder.prototype, 'stop').mockResolvedValue(undefined);
    recordingSessionService.reset();
    localStorage.clear();
    backend = installFakeBackend();
    disk = {}; commands = []; captions = [];
    const backendInvoke = vi.mocked(invoke).getMockImplementation()!;
    vi.mocked(invoke).mockImplementation((async (cmd: string, args: Record<string, unknown>) => {
        commands.push(cmd);
        const answer = disk[cmd];
        if (typeof answer === 'string') throw answer;
        if (answer !== undefined) return answer;
        if (cmd === 'get_audio_dir') return '/audio';
        if (cmd === 'save_subtitles') { captions = args.subtitles as { id: string }[]; return null; }
        return backendInvoke(cmd, args);
    }) as typeof invoke);
    await authService.setCurrentUser('student');
    const stamps = { created_at: '2026-12-14T18:00:00Z', updated_at: '2026-12-14T18:00:00Z' };
    backend.courses.set('c', { id: 'c', title: 'CS', ...stamps });
    for (const id of ['l', 'next']) {
        backend.lectures.set(id, {
            id, course_id: 'c', title: 'Routing', status: 'recording', duration: 0,
            date: stamps.created_at, ...stamps,
        });
    }
    toastService.clear();
    stopToasts = toastService.subscribe(list => { toasts = list; });
    render(<><RecordingStorageAlert /><ConfirmDialog /></>);
});
afterEach(() => {
    stopToasts();
    act(() => recordingSessionService.reset());
    if (confirmService.current()) act(() => confirmService.dismiss());
    vi.restoreAllMocks();
});

const recorder = () => recordingSessionService['recorder'] as AudioRecorder;
const speak = (seconds: number) => {
    for (let i = 0; i < seconds; i++) recorder()['persistPending'].push(new Int16Array(RATE));
};
/** One pass of the five-second timer. */
const tick = () => act(async () => {
    recorder()['persistTick']();
    await vi.waitFor(() => expect(recorder()['persistWrite']).toBeNull());
});
const say = (text: string) => act(() => {
    subtitleService.addSegment({
        id: text, text, startTime: Date.now(), endTime: Date.now() + 1000,
        roughText: text, displayText: text, source: 'rough',
    } as Parameters<typeof subtitleService.addSegment>[0]);
});
const start = (id = 'l') => act(() => recordingSessionService.start('c', id));
const stop = () => act(() => recordingSessionService.stop());
const click = (name: string | RegExp) => act(async () => {
    fireEvent.click(screen.getByRole('button', { name }));
});
const lastToast = () => toasts[toasts.length - 1];

it('does not open the microphone when the folder refuses the trial write', async () => {
    disk.check_recording_storage = '[read_only] /audio/in-progress: Permission denied';
    await expect(start()).rejects.toThrow(/不能寫入，所以沒有開始錄音.*處理好再試一次/);
    expect(openMic).not.toHaveBeenCalled();
    expect(recordingSessionService.getState().status).toBe('idle');
});

it('interrupts within one flush, stays visible after being read, and clears on recovery', async () => {
    await start();
    say('one');
    disk.append_pcm_chunk = '[disk_full] No space left on device';
    speak(5);
    await tick();
    expect(screen.getByRole('alertdialog')).toHaveTextContent(/硬碟空間不夠.*5 秒.*最多留 30 分鐘/);

    await click('知道了，繼續錄');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent('錄音寫不進硬碟');
    expect(recordingSessionService.getState().status).toBe('recording');

    delete disk.append_pcm_chunk;
    commands.length = 0;
    await tick();
    expect(screen.queryByRole('alert')).toBeNull();
    await waitFor(() => expect(lastToast().detail).toBe('剛才的聲音也補寫進去了，沒有少。'));
    expect(lastToast().durationMs).toBe(0);
    // The crash backup gets the captions it missed.
    await waitFor(() => expect(commands).toContain('append_transcript_segment'));
});

it('speaks up again once sound is really being lost, and says so after saving', async () => {
    await start();
    disk.append_pcm_chunk = '[disk_full] No space left on device';
    speak(5);
    await tick();
    await click('知道了，繼續錄');
    speak(30 * 60);
    await tick();
    expect(screen.getByRole('alertdialog')).toHaveTextContent(/5 秒的聲音救不回來/);

    disk.append_pcm_chunk = { bytes: 0, filled_samples: 5 * RATE };
    recorder()['persistPending'].splice(1);
    await tick();
    await waitFor(() => expect(lastToast().detail).toMatch(/約 5 秒的聲音沒有存到，在錄音裡會是靜音/));
    await stop();
    expect(lastToast()).toMatchObject({ type: 'warning', message: '錄音已儲存，但中間少了一段聲音' });
});

it('keeps the captions when the audio cannot be saved, and tells the truth about both', async () => {
    await start();
    say('one'); say('two');
    speak(5);
    await tick();
    disk.append_pcm_chunk = '[read_only] Permission denied';
    speak(3);
    await stop();

    expect(captions).toHaveLength(2);
    expect(backend.lectures.get('l')?.status).toBe('recording');
    expect(screen.getByRole('alertdialog')).toHaveTextContent(
        /錄音資料夾裡有約 5 秒的聲音.*約 3 秒的聲音只在記憶體.*字幕 2 句已存好/);
    expect(lastToast().detail).toMatch(/音檔還沒存好.*3 秒只在記憶體，關掉 App 就會不見.*字幕已存好/);

    // Still refused: nothing is dropped, the reason stays on screen.
    await click('再試一次');
    expect(screen.getByRole('alertdialog')).toHaveTextContent('音檔還是存不了：錄音資料夾不能寫入');

    delete disk.append_pcm_chunk;
    await click('再試一次');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(backend.lectures.get('l')).toMatchObject({
        status: 'completed', audio_path: expect.stringMatching(/lecture_l_.*\.wav$/),
    });
    expect(recordingSessionService.getState().stopPhase).toBe('done');
    expect(lastToast().message).toBe('錄音已儲存');
});

it('still saves the audio when the captions fail, and retries only the captions', async () => {
    await start();
    say('one');
    speak(1);
    disk.save_subtitles = 'database or disk is full';
    await stop();
    expect(screen.getByRole('alertdialog')).toHaveTextContent('字幕 1 句還沒存進資料庫');
    expect(screen.queryByRole('button', { name: /另存到別處/ })).toBeNull();

    delete disk.save_subtitles;
    commands.length = 0;
    await click('再試一次');
    expect(captions).toHaveLength(1);
    expect(commands).not.toContain('finalize_recording');
    expect(backend.lectures.get('l')?.status).toBe('completed');
});

it('does not claim the audio is gone when only the captions were given up', async () => {
    await start();
    say('one');
    speak(1);
    disk.save_subtitles = 'database or disk is full';
    await stop();
    await click('不存了');
    expect(screen.getByRole('dialog')).toHaveTextContent('還沒存好的 1 句字幕也會消失');
    await act(async () => confirmService.accept());
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(recordingSessionService.getState().audioOutcome).toBeUndefined();
    expect(backend.lectures.get('l')?.audio_path).toMatch(/\.wav$/);
});

it('saves the audio to a place the user picks', async () => {
    await start();
    speak(2);
    disk.append_pcm_chunk = '[missing] No such file or directory';
    await stop();
    vi.mocked(save).mockResolvedValueOnce('/usb/a.wav');
    disk.begin_recording_copy = '[disk_full] no space';
    await click(/另存到別處/);
    await waitFor(() => expect(screen.getByRole('alertdialog'))
        .toHaveTextContent('沒有另存成功：選的位置空間不夠'));

    vi.mocked(save).mockResolvedValueOnce('/usb/a.wav');
    disk.begin_recording_copy = 0;
    await click(/另存到別處/);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(commands[commands.length - 1]).not.toBe('finalize_recording');
    expect(lastToast()).toMatchObject({ type: 'success', message: '錄音已另存' });
    expect(lastToast().detail).toContain('/usb/a.wav');
    expect(recordingSessionService.getState().audioOutcome).toBe('copied');
    // The beginning left in the folder must not come back as the whole lecture.
    disk.try_recover_audio_path = 'lecture_l_1.wav';
    await expect(recoverAudioPath('l')).resolves.toBeNull();
    expect(savedElsewhere('l')).toBe('/usb/a.wav');
    expect(backend.lectures.get('l')?.status).toBe('completed');
});

it('takes back "only part was saved" once everything is saved', async () => {
    await start();
    speak(5);
    await tick();
    disk.append_pcm_chunk = '[missing] No such file or directory';
    speak(2);
    await stop();
    vi.mocked(save).mockResolvedValueOnce('/usb/a.wav');
    disk.begin_recording_copy = 0;
    await click(/另存到別處/);
    await waitFor(() => expect(toasts.map(t => t.message)).toContain('只另存了一部分錄音'));
    expect(savedElsewhere('l')).toBeNull();

    delete disk.append_pcm_chunk;
    await click('再試一次');
    await waitFor(() => expect(lastToast().message).toBe('錄音已儲存'));
    expect(toasts.map(t => t.message)).not.toContain('只另存了一部分錄音');
});

it('takes back "nothing is missing" when the disk fails again', async () => {
    await start();
    disk.append_pcm_chunk = '[missing] gone';
    speak(5);
    await tick();
    delete disk.append_pcm_chunk;
    await tick();
    await waitFor(() => expect(toasts).toHaveLength(1));
    disk.append_pcm_chunk = '[missing] gone';
    speak(5);
    await tick();
    await waitFor(() => expect(toasts).toHaveLength(0));
});

it('does not let the next recording wipe audio that is still only in memory', async () => {
    await start();
    speak(2);
    disk.append_pcm_chunk = '[read_only] no';
    await stop();
    await expect(start('next')).rejects.toThrow('上一堂課的錄音還沒存好');
    expect(recorder().getPersistenceStatus().unsavedSec).toBe(2);

    await click('稍後處理');
    expect(screen.getByRole('alert')).toHaveTextContent('上一堂課還沒全部存好');
    await click('處理');
    await click('不存了');
    await act(async () => confirmService.dismiss());
    expect(recorder().getPersistenceStatus().unsavedSec).toBe(2);
    await click('不存了');
    await act(async () => confirmService.accept());
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(recordingSessionService.getState().audioOutcome).toBe('discarded');

    delete disk.append_pcm_chunk;
    await start('next');
    expect(recordingSessionService.getState()).toMatchObject({ status: 'recording', lectureId: 'next' });
});

it('gives the reserved space back before the captions are written', async () => {
    await start();
    say('one');
    speak(1);
    disk.append_pcm_chunk = '[disk_full] no space';
    commands.length = 0;
    await stop();
    expect(commands.indexOf('release_recording_reserve')).toBeGreaterThan(-1);
    expect(commands.indexOf('release_recording_reserve')).toBeLessThan(commands.indexOf('save_subtitles'));
});
