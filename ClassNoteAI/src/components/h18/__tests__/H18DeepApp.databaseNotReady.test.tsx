import { act, render, screen } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { afterEach, expect, it, vi } from 'vitest';
import { authService } from '../../../services/authService';
import H18DeepApp from '../H18DeepApp';

const course = {
    id: 'net', user_id: 'student', title: '計算機網路', is_deleted: false,
    created_at: '2026-12-14T18:00:00Z', updated_at: '2026-12-14T18:00:00Z',
};

afterEach(() => { vi.useRealTimers(); });

it('shows the courses by itself once the database answers', async () => {
    await authService.setCurrentUser('student');
    vi.useFakeTimers();
    let ready = false;
    let loads = 0;
    vi.mocked(invoke).mockImplementation(async (command: string) => {
        if (command === 'list_courses') {
            loads++;
            if (!ready) throw '數據庫連接失敗: database is locked';
            return [course];
        }
        return /^(list_|get_all)/.test(command) ? [] : null;
    });
    const { unmount } = render(<H18DeepApp onRequestClose={vi.fn()} />);
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(screen.queryAllByText(/計算機/)).toHaveLength(0);
    expect(loads).toBeGreaterThan(1);

    ready = true;
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(screen.queryAllByText(/計算機/).length).toBeGreaterThan(0);

    // Loaded: no more polling, and none after leaving the page.
    const settled = loads;
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(loads).toBe(settled);
    unmount();
});
