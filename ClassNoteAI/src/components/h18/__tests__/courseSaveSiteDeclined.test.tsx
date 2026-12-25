/**
 * Answering "no" to the question about the announcements site used to keep
 * every other change on the course page from being saved.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setMockInvokeResult } from '../../../test/setup';
import { authService } from '../../../services/authService';
import { allowSite } from '../../../services/siteAccess';
import { toastService } from '../../../services/toastService';
import type { Course } from '../../../types';
import CourseEditPage from '../CourseEditPage';

const OLD_LINK = 'https://canvas.school.test/feeds/old.atom';
const NEW_LINK = 'https://canvas.other.test/feeds/new.atom';
const DECLINED = '沒有允許連到 canvas.school.test，所以沒有讀取。';
const course: Course = {
    id: 'net', user_id: 'student', title: '計算機網路', is_deleted: false,
    created_at: '2026-12-14T18:00:00Z', updated_at: '2026-12-14T18:00:00Z',
    syllabus_info: { time: '週一 10:00', canvas_announcements_rss: OLD_LINK },
};
const savedCourses = () => vi.mocked(invoke).mock.calls
    .filter(([command]) => command === 'save_course')
    .map(([, args]) => (args as { course: Course }).course);
const linkField = () => screen.getByPlaceholderText(/canvas\.example\.edu/);

async function openAndChangeTime() {
    const back = vi.fn();
    render(<CourseEditPage courseId={course.id} onBack={back} />);
    fireEvent.change(await screen.findByDisplayValue('週一 10:00'), { target: { value: '週二 14:00' } });
    return back;
}
const save = () => fireEvent.click(screen.getByRole('button', { name: '✓ 儲存' }));

beforeEach(async () => {
    vi.mocked(invoke).mockClear();
    await authService.setCurrentUser('student');
    setMockInvokeResult('get_course', course);
    setMockInvokeResult('save_course', undefined);
    vi.mocked(allowSite).mockRejectedValue(new Error(DECLINED));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
    vi.mocked(allowSite).mockResolvedValue(undefined);
    vi.restoreAllMocks();
});

it('saves the other changes when the site of an existing link is declined', async () => {
    const warning = vi.spyOn(toastService, 'warning').mockReturnValue(1);
    const back = await openAndChangeTime();
    save();
    await waitFor(() => expect(back).toHaveBeenCalledOnce());
    expect(savedCourses()).toHaveLength(1);
    expect(savedCourses()[0].syllabus_info).toMatchObject({ time: '週二 14:00', canvas_announcements_rss: OLD_LINK });
    expect(warning).toHaveBeenCalledWith('課程已儲存，但目前讀不到公告', DECLINED);
});

it('saves the other changes but not a new link whose site is declined, and stays on the page', async () => {
    const back = await openAndChangeTime();
    fireEvent.change(linkField(), { target: { value: NEW_LINK } });
    save();
    expect(await screen.findByText(/其他修改已儲存，公告連結沒有儲存/)).toHaveTextContent(DECLINED);
    expect(savedCourses()).toHaveLength(1);
    expect(savedCourses()[0].syllabus_info).toMatchObject({ time: '週二 14:00', canvas_announcements_rss: OLD_LINK });
    expect(back).not.toHaveBeenCalled();
    // What was typed stays, so allowing the site later only takes another save.
    expect(linkField()).toHaveValue(NEW_LINK);

    vi.mocked(allowSite).mockResolvedValue(undefined);
    await waitFor(() => expect(screen.getByRole('button', { name: '✓ 儲存' })).toBeEnabled());
    save();
    await waitFor(() => expect(back).toHaveBeenCalledOnce());
    expect(savedCourses()[1].syllabus_info).toMatchObject({ time: '週二 14:00', canvas_announcements_rss: NEW_LINK });
});

it('does not claim anything was saved when saving itself fails', async () => {
    setMockInvokeResult('save_course', new Error('資料庫忙碌中'));
    const back = await openAndChangeTime();
    fireEvent.change(linkField(), { target: { value: NEW_LINK } });
    save();
    expect(await screen.findByText(/資料庫忙碌中/)).toBeInTheDocument();
    expect(screen.queryByText(/已儲存/)).toBeNull();
    expect(back).not.toHaveBeenCalled();
});
