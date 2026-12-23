/** 當機救回視窗：每顆按鈕對沒存好的錄音做了什麼。 */
import { act, fireEvent, render, screen, waitFor, cleanup } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const processRecoveredLecture = vi.fn();
vi.mock('../../services/recordingSessionService', () => ({
    recordingSessionService: {
        processRecoveredLecture: (...args: unknown[]) => processRecoveredLecture(...args),
    },
}));

import { recordingRecoveryService, type RecoverableSession } from '../../services/recordingRecoveryService';
import { confirmService } from '../../services/confirmService';
import { toastService } from '../../services/toastService';
import RecoveryPromptModal from '../RecoveryPromptModal';

const session = (id: string, extra: Partial<RecoverableSession> = {}) => ({
    lectureId: id, lecture: { id, title: `課堂 ${id}`, courseId: 'c-1' }, durationSeconds: 2400,
    startedAt: '2026-12-14T18:00:00Z', bytes: 230_400_000, transcriptSegments: 312, ...extra,
}) as RecoverableSession;

function Host({ initial }: { initial: RecoverableSession[] }) {
    const [sessions, setSessions] = useState(initial);
    return <RecoveryPromptModal sessions={sessions}
        onSessionResolved={id => setSessions(list => list.filter(s => s.lectureId !== id))}
        onAllResolved={() => setSessions([])} />;
}
const click = async (name: string | RegExp) => {
    await act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
};

let recover: ReturnType<typeof vi.spyOn>;
let discard: ReturnType<typeof vi.spyOn>;
let toastShow: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
    recover = vi.spyOn(recordingRecoveryService, 'recover').mockResolvedValue('/audio/a.wav');
    discard = vi.spyOn(recordingRecoveryService, 'discard').mockResolvedValue(undefined as never);
    toastShow = vi.spyOn(toastService, 'show').mockReturnValue(1);
    processRecoveredLecture.mockReset().mockResolvedValue(undefined);
    if (confirmService.current()) confirmService.dismiss();
});
afterEach(() => {
    cleanup();
    if (confirmService.current()) confirmService.dismiss();
    vi.restoreAllMocks();
});

describe('RecoveryPromptModal', () => {
    it('shows how much audio and transcript survived the crash', () => {
        render(<Host initial={[session('a')]} />);
        screen.getByText('課堂 a');
        screen.getByText('約 40 分鐘');
        screen.getByText(/含 312 段已轉錄字幕/);
    });

    it('restores the recording, says where it went, and runs the index and summary it missed', async () => {
        render(<Host initial={[session('a')]} />);
        await click('還原');
        expect(recover).toHaveBeenCalledWith('a', 2400, undefined);
        expect(screen.queryByText(/未完成的錄音/)).toBeNull();
        type Shown = { message?: string; detail?: string; action?: { navRequest?: unknown } };
        const notice = toastShow.mock.calls
            .map((call: unknown[]) => call[0] as Shown)
            .find((shown: Shown) => shown.message === '錄音已還原');
        expect(notice?.detail).toContain('課堂 a');
        expect(notice?.detail).toContain('40 分 0 秒');
        expect(notice?.action?.navRequest).toMatchObject({ kind: 'lecture', lectureId: 'a' });
        await waitFor(() => expect(processRecoveredLecture).toHaveBeenCalledWith('a'));
    });

    it('never discards without confirmation, and asks in the app\'s own dialog', async () => {
        const nativeConfirm = vi.spyOn(window, 'confirm');
        render(<Host initial={[session('a')]} />);
        await click('丟棄');
        await waitFor(() => expect(confirmService.current()).not.toBeNull());
        expect(nativeConfirm).not.toHaveBeenCalled();
        expect(confirmService.current()?.variant).toBe('danger');
        expect(confirmService.current()?.message).toContain('約 40 分鐘');
        await act(async () => { confirmService.dismiss(); });
        expect(discard).not.toHaveBeenCalled();
        screen.getByText('課堂 a');

        await click('丟棄');
        await waitFor(() => expect(confirmService.current()).not.toBeNull());
        await act(async () => { confirmService.accept(); });
        await waitFor(() => expect(discard).toHaveBeenCalledWith('a', true));
        await waitFor(() => expect(screen.queryByText('課堂 a')).toBeNull());
        expect(processRecoveredLecture).not.toHaveBeenCalled();
    });

    it('keeps a failed restore on screen, and lets the user skip it for now', async () => {
        recover.mockRejectedValueOnce(new Error('磁碟已滿'));
        render(<Host initial={[session('a')]} />);
        await click('還原');
        screen.getByText(/磁碟已滿/);
        expect(toastShow).not.toHaveBeenCalled();
        expect(processRecoveredLecture).not.toHaveBeenCalled();
        await click('暫時跳過');
        expect(discard).not.toHaveBeenCalled();
        expect(screen.queryByText('課堂 a')).toBeNull();
    });

    it('offers no discard for audio that is already saved to disk', () => {
        render(<Host initial={[session('a', { finalizedPath: '/audio/a.wav' }), session('b')]} />);
        screen.getByRole('button', { name: '下次再處理' });
        expect(screen.queryByRole('button', { name: /全部丟棄/ })).toBeNull();
    });
});
