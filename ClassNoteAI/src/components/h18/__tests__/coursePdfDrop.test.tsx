/**
 * Regression #100 · dropping a syllabus PDF onto the create / edit course
 * surfaces. The H18 redesign kept the dashed drop box but not the native
 * drop listener, so a drop silently did nothing.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { invoke } from '@tauri-apps/api/core';
import { readFile } from '@tauri-apps/plugin-fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setMockInvokeResult } from '../../../test/setup';
import { authService } from '../../../services/authService';
import { storageService } from '../../../services/storageService';
import { toastService } from '../../../services/toastService';
import * as platform from '../../../utils/platform';
import type { Course } from '../../../types';
import AddCourseDialog from '../AddCourseDialog';
import CourseEditPage from '../CourseEditPage';

type Drop = (event: { payload: Record<string, unknown> }) => void;
const listeners = new Set<Drop>();
const bytes = new Uint8Array([37, 80, 68, 70, 45]);
const course: Course = {
    id: 'net', user_id: 'student', title: '計算機網路', is_deleted: false,
    created_at: '2026-12-14T18:00:00Z', updated_at: '2026-12-14T18:00:00Z',
};

beforeEach(async () => {
    listeners.clear();
    vi.mocked(getCurrentWebview).mockReturnValue({
        onDragDropEvent: async (cb: Drop) => {
            listeners.add(cb);
            return () => { listeners.delete(cb); };
        },
    } as unknown as ReturnType<typeof getCurrentWebview>);
    vi.mocked(readFile).mockResolvedValue(bytes);
    await authService.setCurrentUser('student');
    setMockInvokeResult('get_course', course);
});
afterEach(() => {
    vi.restoreAllMocks();
    delete (document as { elementFromPoint?: unknown }).elementFromPoint;
    vi.unstubAllGlobals();
});

/** Lay the drop box out at CSS (100,200)–(500,300); jsdom has no layout. */
function placeBox(box: HTMLElement) {
    box.getBoundingClientRect = () => ({ left: 100, top: 200, right: 500, bottom: 300 }) as DOMRect;
    document.elementFromPoint = () => box;
}
async function send(type: 'over' | 'drop', x: number, y: number, paths = ['/tmp/syllabus.PDF']) {
    await waitFor(() => expect(listeners.size).toBeGreaterThan(0));
    await act(async () => {
        listeners.forEach(cb => cb({ payload: { type, position: { x, y }, paths } }));
    });
}
const dropBox = (label: RegExp) => screen.getByRole('button', { name: label });

describe('create course', () => {
    async function openFileMode(os: 'macos' | 'windows') {
        vi.spyOn(platform, 'getPlatform').mockReturnValue(os);
        vi.stubGlobal('devicePixelRatio', 2);
        const submit = vi.fn();
        render(<AddCourseDialog isOpen onSubmit={submit} onClose={vi.fn()} prefill={{ title: '網路' }} />);
        fireEvent.click(screen.getByText('上傳檔案'));
        const box = dropBox(/點擊選擇檔案/);
        placeBox(box);
        return { submit, box };
    }

    // macOS reports points, Windows reports physical pixels (here at 200 %).
    it.each([['macos', 300, 250], ['windows', 600, 500]] as const)(
        'accepts a PDF dropped on the box on a high-DPI %s screen and submits its bytes',
        async (os, x, y) => {
            const { submit } = await openFileMode(os);
            await send('over', x, y);
            screen.getByText('放開以匯入 PDF');
            await send('drop', x, y);
            await screen.findByText(/syllabus\.PDF/);
            expect(readFile).toHaveBeenCalledWith('/tmp/syllabus.PDF');
            fireEvent.click(screen.getByRole('button', { name: /建立/ }));
            await waitFor(() => expect(submit).toHaveBeenCalledWith(
                '網路', '', bytes.buffer, undefined, undefined, undefined));
        });

    it('rejects a non-PDF drop with a message and keeps create disabled', async () => {
        const error = vi.spyOn(toastService, 'error');
        await openFileMode('macos');
        await send('drop', 300, 250, ['/tmp/notes.docx']);
        await waitFor(() => expect(error).toHaveBeenCalledWith('無法讀取課綱', '只支援 PDF 檔案。'));
        expect(readFile).not.toHaveBeenCalled();
        expect(screen.getByRole('button', { name: /建立/ })).toBeDisabled();
    });

    it('ignores drops outside the box and stops listening in text mode', async () => {
        await openFileMode('macos');
        await send('drop', 20, 20);
        expect(readFile).not.toHaveBeenCalled();
        fireEvent.click(screen.getByText('貼文字'));
        await waitFor(() => expect(listeners.size).toBe(0));
    });
});

it('edit course: dropped PDF is re-imported, then the new summary and schedule are shown and saved', async () => {
    vi.spyOn(platform, 'getPlatform').mockReturnValue('macos');
    const reimport = vi.spyOn(storageService, 'saveCourseWithSyllabus').mockResolvedValue(undefined as never);
    const back = vi.fn();
    render(<CourseEditPage courseId="net" onBack={back} />);
    fireEvent.click(await screen.findByText('上傳檔案'));
    placeBox(dropBox(/點擊選擇新 PDF/));
    await send('drop', 300, 250);
    await screen.findByText(/syllabus\.PDF/);
    fireEvent.click(screen.getByRole('button', { name: /套用新 PDF/ }));
    await waitFor(() => expect(reimport).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'net' }),
        { pdfData: bytes.buffer, forceRegenerate: true },
    ));

    // The background pipeline finishes and announces the course.
    setMockInvokeResult('get_course', { ...course, syllabus_info: {
        overview: '本課介紹分層網路架構。', schedule: ['(12/14) 路由', '(12/16) 壅塞控制'],
    } });
    await act(async () => {
        window.dispatchEvent(new CustomEvent('classnote-course-updated', { detail: { courseId: 'net' } }));
    });
    await screen.findByDisplayValue('本課介紹分層網路架構。');
    screen.getByDisplayValue('(12/16) 壅塞控制');

    fireEvent.click(screen.getByRole('button', { name: '✓ 儲存' }));
    await waitFor(() => expect(back).toHaveBeenCalledOnce());
    expect(invoke).toHaveBeenCalledWith('save_course', {
        userId: 'student',
        course: expect.objectContaining({ syllabus_info: expect.objectContaining({
            overview: '本課介紹分層網路架構。', schedule: ['(12/14) 路由', '(12/16) 壅塞控制'],
        }) }),
    });
});
