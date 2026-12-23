/**
 * Review page audio relink (#72): a stale stored path must be recovered
 * through the backend, and a lost file must be reported, not played.
 */
import { render, screen, waitFor } from '@testing-library/react';
import { invoke, convertFileSrc } from '@tauri-apps/api/core';
import { exists } from '@tauri-apps/plugin-fs';
import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({
    invoke: vi.fn(),
    convertFileSrc: vi.fn((path: string) => `asset://${path}`),
}));

import { installFakeBackend } from '../../../test/fakeBackend';
import { authService } from '../../../services/authService';
import H18ReviewPage from '../H18ReviewPage';

async function open(recovered: string | null) {
    const backend = installFakeBackend();
    const base = vi.mocked(invoke).getMockImplementation()!;
    vi.mocked(invoke).mockImplementation(((command: string, args?: Record<string, unknown>) =>
        command === 'try_recover_audio_path' ? Promise.resolve(recovered)
            : command === 'get_audio_dir' ? Promise.resolve('/data/audio')
                : base(command, args)) as typeof invoke);
    const stamps = { created_at: '2026-12-14T18:00:00Z', updated_at: '2026-12-14T18:00:00Z' };
    backend.courses.set('c', { id: 'c', title: 'CS', ...stamps });
    backend.lectures.set('l', {
        id: 'l', course_id: 'c', title: 'Routing', status: 'completed', duration: 60,
        date: stamps.created_at, audio_path: '/old-install/audio/l.wav', ...stamps,
    });
    render(<H18ReviewPage courseId="c" lectureId="l" onBack={vi.fn()} />);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('try_recover_audio_path', { lectureId: 'l' }));
}

beforeEach(async () => {
    // only the recovered file is on disk; the stored path is stale
    vi.mocked(exists).mockImplementation(async path => path === '/data/audio/l.wav');
    await authService.setCurrentUser('student');
});

it('enables playback from the recovered file', async () => {
    await open('/data/audio/l.wav');
    await waitFor(() => expect(screen.getByRole('button', { name: /播放器/ })).toBeEnabled());
    expect(convertFileSrc).toHaveBeenCalledWith('/data/audio/l.wav');
});

it('disables playback and says so when the file is really gone', async () => {
    await open(null);
    const player = await screen.findByRole('button', { name: '無音訊' });
    expect(player).toBeDisabled();
    await waitFor(() => expect(player).toHaveAttribute('title', '音訊檔不存在或路徑遺失'));
});
