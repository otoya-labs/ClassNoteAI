/** Crash-recovery prompt: what each button does to the unsaved recording. */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordingRecoveryService, type RecoverableSession } from '../../services/recordingRecoveryService';
import RecoveryPromptModal from '../RecoveryPromptModal';

const session = (id: string, extra: Partial<RecoverableSession> = {}) => ({
    lectureId: id, lecture: { id, title: `課堂 ${id}` }, durationSeconds: 120,
    startedAt: '2026-12-14T18:00:00Z', bytes: 2_000_000, transcriptSegments: 3, ...extra,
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
beforeEach(() => {
    recover = vi.spyOn(recordingRecoveryService, 'recover').mockResolvedValue('/audio/a.wav');
    discard = vi.spyOn(recordingRecoveryService, 'discard').mockResolvedValue(undefined as never);
});
afterEach(() => vi.restoreAllMocks());

describe('RecoveryPromptModal', () => {
    it('restores the recording and closes', async () => {
        render(<Host initial={[session('a')]} />);
        screen.getByText(/含 3 段已轉錄字幕/);
        await click('還原');
        expect(recover).toHaveBeenCalledWith('a', 120, undefined);
        expect(screen.queryByText(/未完成的錄音/)).toBeNull();
    });

    it('never discards without confirmation', async () => {
        const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
        render(<Host initial={[session('a')]} />);
        await click('丟棄');
        expect(discard).not.toHaveBeenCalled();
        screen.getByText('課堂 a');
        confirm.mockReturnValue(true);
        await click('丟棄');
        expect(discard).toHaveBeenCalledWith('a', true);
        expect(screen.queryByText('課堂 a')).toBeNull();
    });

    it('keeps a failed restore on screen, and lets the user skip it for now', async () => {
        recover.mockRejectedValueOnce(new Error('磁碟已滿'));
        render(<Host initial={[session('a')]} />);
        await click('還原');
        screen.getByText(/磁碟已滿/);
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
