/**
 * The recording page driven only through its buttons, with the real
 * recordingSessionService and storageService underneath. Only the hardware
 * edge (AudioRecorder) and ASR are faked, so no microphone is opened.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const recorder = vi.hoisted(() => ({
    openStream: vi.fn(async () => undefined),
    onChunk: vi.fn(),
    enablePersistence: vi.fn(),
    start: vi.fn(async () => undefined),
    pause: vi.fn(),
    resume: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    getInputDeviceInfo: vi.fn(() => ({ deviceId: 'd', label: 'Fake mic', sampleRate: 48_000 })),
    flushPersistenceNow: vi.fn(async () => true),
    finalizeToDisk: vi.fn(async (path: string): Promise<string | null> => path),
    mediaStream: null,
}));
vi.mock('../../../services/audioRecorder', () => ({
    AudioRecorder: class { constructor() { return recorder; } },
}));
vi.mock('../../../services/transcriptionService', () => ({
    transcriptionService: {
        detachSubtitleBridge: vi.fn(), setLectureId: vi.fn(), start: vi.fn(async () => undefined),
        stop: vi.fn(async () => undefined), pause: vi.fn(), resume: vi.fn(),
        addAudioChunk: vi.fn(), clear: vi.fn(), setLanguages: vi.fn(),
    },
}));

import { invoke } from '@tauri-apps/api/core';
import { installFakeBackend } from '../../../test/fakeBackend';
import { authService } from '../../../services/authService';
import { confirmService } from '../../../services/confirmService';
import { recordingSessionService } from '../../../services/recordingSessionService';
import { toastService } from '../../../services/toastService';
import { mediaPermissionService } from '../../../services/mediaPermissionService';
import ConfirmDialog from '../../ConfirmDialog';
import H18RecordingPage from '../H18RecordingPage';

let backend: ReturnType<typeof installFakeBackend>;
beforeEach(async () => {
    recordingSessionService.reset();
    backend = installFakeBackend();
    await authService.setCurrentUser('student');
    const stamps = { created_at: '2026-12-14T18:00:00Z', updated_at: '2026-12-14T18:00:00Z' };
    backend.courses.set('c', { id: 'c', title: 'CS', ...stamps });
    backend.lectures.set('l', {
        id: 'l', course_id: 'c', title: 'Routing', status: 'draft', duration: 0,
        date: stamps.created_at, ...stamps,
    });
});
afterEach(() => {
    recordingSessionService.reset();
    if (confirmService.current()) confirmService.dismiss();
    vi.restoreAllMocks();
});

async function open() {
    const back = vi.fn();
    render(<><H18RecordingPage courseId="c" lectureId="l" onBack={back} /><ConfirmDialog /></>);
    const start = screen.getByRole('button', { name: /開始錄音/ });
    await waitFor(() => expect(start).toBeEnabled());
    return back;
}
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const click = async (name: string | RegExp) => {
    await act(async () => { fireEvent.click(button(name)); });
};

it('start → pause → resume → finish: every button follows the session and the lecture is saved', async () => {
    const back = await open();
    expect(button(/結束 · 儲存/)).toBeDisabled();
    expect(button(/標記考點/)).toBeDisabled();

    await click(/開始錄音/);
    await waitFor(() => expect(button('暫停')).toBeEnabled());
    expect(recorder.start).toHaveBeenCalledOnce();
    expect(backend.lectures.get('l')?.status).toBe('recording');
    expect(button(/結束 · 儲存/)).toBeEnabled();

    await click('暫停');
    expect(recorder.pause).toHaveBeenCalledOnce();
    expect(screen.getByLabelText('已暫停')).toBeInTheDocument();

    await click('繼續錄');
    expect(recorder.resume).toHaveBeenCalledOnce();
    expect(screen.queryByLabelText('已暫停')).toBeNull();

    await click(/結束 · 儲存/);
    expect(recorder.stop).not.toHaveBeenCalled(); // still waiting for the confirmation
    await click('結束');
    await waitFor(() => expect(button('完成 →')).toBeEnabled());
    expect(recorder.stop).toHaveBeenCalled();
    expect(backend.lectures.get('l')?.status).toBe('completed');

    await click('完成 →');
    expect(back).toHaveBeenCalledOnce();
});

it('microphone permission denied: explains what to do, returns to draft, and a retry records', async () => {
    const toast = vi.spyOn(toastService, 'error');
    const denied = mediaPermissionService.normalizeMicrophoneError(
        new DOMException('denied', 'NotAllowedError'));
    recorder.start.mockRejectedValueOnce(denied);
    await open();

    await click(/開始錄音/);
    await waitFor(() => expect(toast).toHaveBeenCalledWith('無法開始錄音', denied.message));
    // Wording differs per OS; every variant tells the user to allow access.
    expect(denied.message).toMatch(/允許/);
    expect(backend.lectures.get('l')?.status).toBe('draft');
    expect(button(/開始錄音/)).toBeEnabled();
    expect(button(/結束 · 儲存/)).toBeDisabled();

    await click(/開始錄音/);
    await waitFor(() => expect(button('暫停')).toBeEnabled());
});

it('says the save failed, not that it succeeded, when no audio file could be written', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    recorder.finalizeToDisk.mockResolvedValueOnce(null);
    await open();
    await click(/開始錄音/);
    await waitFor(() => expect(button('暫停')).toBeEnabled());
    await click(/結束 · 儲存/);
    await click('結束');
    await waitFor(() => expect(button('回到課程')).toBeEnabled());
    screen.getByText('儲存失敗，請檢查錄音和字幕。');
    expect(backend.lectures.get('l')?.status).not.toBe('completed');
});

it('stays idle and explains itself when the recording folder refuses writes, then starts on retry', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    recorder.start.mockClear();
    const answer = vi.mocked(invoke).getMockImplementation()!;
    let refused = true;
    vi.mocked(invoke).mockImplementation((async (cmd: string, args: Record<string, unknown>) => {
        if (cmd === 'check_recording_storage' && refused) throw '[disk_full] No space left on device';
        return answer(cmd, args);
    }) as typeof invoke);
    await open();
    await click(/開始錄音/);
    await waitFor(() => expect(screen.getByRole('dialog')).toHaveTextContent(/還沒開始錄音.*硬碟空間不夠.*騰出空間/));
    expect(recorder.start).not.toHaveBeenCalled();
    expect(backend.lectures.get('l')?.status).toBe('draft');

    refused = false;
    await click('再試一次');
    await waitFor(() => expect(button('暫停')).toBeEnabled());
    expect(backend.lectures.get('l')?.status).toBe('recording');
});
