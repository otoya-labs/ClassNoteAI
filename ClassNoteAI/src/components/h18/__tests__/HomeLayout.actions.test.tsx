import { useState } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { openUrl } from '@tauri-apps/plugin-opener';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Course } from '../../../types';
import HomeLayout, { type HomeVariant } from '../HomeLayout';
import { useAggregatedCanvasInbox, type InboxItem } from '../useAggregatedCanvasInbox';

vi.mock('../useAggregatedCanvasInbox', () => ({ useAggregatedCanvasInbox: vi.fn() }));
vi.mock('../../../services/storageService', () => ({
    storageService: {
        getAppSettings: async () => null,
        listLecturesByCourse: async (courseId: string) => [{
            id: `lecture-${courseId}`,
            course_id: courseId,
            title: courseId === 'db' ? '索引入門' : '封包交換',
            date: '2026-12-07',
            duration: 3600,
            status: 'completed',
        }],
    },
}));

const courses: Course[] = [
    {
        id: 'net', title: '計算機網路', user_id: 'student', created_at: '2026-12-01',
        syllabus_info: { time: 'Mon 09:00-10:00', end_date: '2026-12-14' },
    },
    {
        id: 'db', title: '資料庫原理', user_id: 'student', created_at: '2026-12-01',
        syllabus_info: { time: 'Mon 10:00-11:00' },
    },
];
const announcement = {
    id: 'announcement-1', title: '講義勘誤', rawTitle: 'Announcement: 講義勘誤',
    author: 'Sam', publishedAt: '2026-12-13T23:00:00Z', updatedAt: '2026-12-13T23:00:00Z',
    contentHtml: '<p>請參考最新的索引範例。</p>', contentText: '請參考最新的索引範例。',
    link: 'https://canvas.example.org/courses/42/discussion_topics/1',
};
const item: InboxItem = {
    id: announcement.id, type: 'announcement', group: 'ann', urgent: true,
    courseId: 'db', courseTitle: '資料庫原理', courseColor: '#008877',
    title: announcement.title, when: new Date(announcement.publishedAt), rawAnnouncement: announcement,
};

async function renderHome(variant: HomeVariant, homeCourses: Course[] = courses) {
    const actions = {
        onOpenCourse: vi.fn(),
        onOpenLecture: vi.fn(),
        onEditCourse: vi.fn(),
        onAskCourse: vi.fn(),
        onPickCourse: vi.fn(),
        onStartNewLecture: vi.fn(),
    };
    function Home() {
        const [selected, setSelected] = useState<Course | null>(homeCourses[0]);
        return (
            <HomeLayout
                {...actions}
                courses={homeCourses}
                selectedCourse={selected}
                variant={variant}
                onPickCourse={(id) => {
                    actions.onPickCourse(id);
                    setSelected(homeCourses.find((course) => course.id === id) ?? null);
                }}
            />
        );
    }
    render(<Home />);
    if (variant !== 'C') await screen.findByTitle('封包交換');
    return actions;
}

describe('HomeLayout actions', () => {
    beforeEach(() => {
        // Both week and today calendars show these classes on Monday morning.
        vi.setSystemTime(new Date(2026, 11, 14, 8));
        vi.mocked(useAggregatedCanvasInbox).mockReturnValue({ items: [item], isFetching: false, errors: [] });
    });
    afterEach(() => { vi.useRealTimers(); });

    it('prepares the next class on the inclusive last day of the course', async () => {
        const actions = await renderHome('A');
        expect(screen.getByTitle('計算機網路 · 09:00-10:00')).toBeInTheDocument();
        expect(screen.getByText('今天 · 12/14 · 09:00-10:00')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: /下一堂課.*準備錄音/ }));
        expect(actions.onStartNewLecture).toHaveBeenCalledWith('net', {
            scheduledDate: new Date(2026, 11, 14, 9),
        });
    });

    it('does not offer a meeting before the first day of the course', async () => {
        const actions = await renderHome('B', [
            { ...courses[0], syllabus_info: { time: 'Mon 09:00-10:00', start_date: '2026-12-15' } },
            courses[1],
        ]);
        expect(screen.queryByTitle('計算機網路 · 09:00-10:00')).not.toBeInTheDocument();
        expect(screen.getByText('7 天後 · 12/21 · 09:00-10:00')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: /下一堂課.*準備錄音/ }));
        expect(actions.onStartNewLecture).toHaveBeenCalledWith('db', {
            scheduledDate: new Date(2026, 11, 14, 10),
        });
    });

    it('shows the next meeting after the end of today’s class, within the course dates', async () => {
        vi.setSystemTime(new Date(2026, 11, 14, 11));
        const actions = await renderHome('A', [{
            ...courses[0],
            syllabus_info: { time: '週一、週三 09:00-10:00', end_date: '2026-12-16' },
        }]);
        expect(screen.getByText('2 天後 · 12/16 · 09:00-10:00')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: /下一堂課.*準備錄音/ }));
        expect(actions.onStartNewLecture).toHaveBeenCalledWith('net', {
            scheduledDate: new Date(2026, 11, 16, 9),
        });
    });

    it('removes the next-class reminder after the last scheduled meeting', async () => {
        vi.setSystemTime(new Date(2026, 11, 14, 10));
        await renderHome('A', [courses[0]]);
        expect(screen.queryByText('下一堂')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /準備錄音/ })).not.toBeInTheDocument();
    });

    it('keeps the current class available until its end alongside the upcoming class', async () => {
        vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
        vi.setSystemTime(new Date(2026, 11, 14, 9));
        const actions = await renderHome('A');
        expect(screen.getByText('今天 · 12/14 · 09:00-10:00')).toBeInTheDocument();
        act(() => { vi.advanceTimersByTime(60_000); });
        expect(screen.getByText('本堂進行中')).toBeInTheDocument();
        expect(screen.queryByText(/開始錄音/)).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: /正在上課.*計算機網路.*準備錄音/ }));
        expect(actions.onStartNewLecture).toHaveBeenCalledWith('net', {
            scheduledDate: new Date(2026, 11, 14, 9),
        });
        fireEvent.click(screen.getByRole('button', { name: /下一堂課.*準備錄音/ }));
        expect(actions.onStartNewLecture).toHaveBeenCalledWith('db', {
            scheduledDate: new Date(2026, 11, 14, 10),
        });
        act(() => { vi.advanceTimersByTime(59 * 60_000); });
        expect(screen.queryByText('本堂進行中')).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: /正在上課.*資料庫原理.*準備錄音/ })).toBeInTheDocument();
    });

    it.each(['A', 'B', 'C'] as const)('%s opens the announcement in its own course and restores the previous view', async (variant) => {
        const actions = await renderHome(variant);
        fireEvent.click(screen.getByText(item.title));
        expect(screen.getByRole('heading', { name: item.title })).toBeInTheDocument();
        expect(screen.getByText(announcement.contentText)).toBeInTheDocument();
        expect(screen.queryByTitle('封包交換')).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: /在 Canvas 開啟/ }));
        expect(openUrl).toHaveBeenCalledWith(announcement.link);
        fireEvent.click(screen.getByRole('button', { name: '進這門課' }));
        expect(actions.onOpenCourse).toHaveBeenCalledWith('db');

        fireEvent.click(screen.getByTitle('返回首頁概覽'));
        expect(screen.queryByText(announcement.contentText)).not.toBeInTheDocument();
        expect(screen.getByText(item.title)).toBeInTheDocument();
        expect(actions.onPickCourse).not.toHaveBeenCalled();
        if (variant === 'C') {
            expect(screen.queryByText('編輯課程')).not.toBeInTheDocument();
        } else {
            expect(await screen.findByTitle('封包交換')).toBeInTheDocument();
        }
    });

    it.each(['A', 'B', 'C'] as const)('%s clears inbox focus on calendar selection', async (variant) => {
        const actions = await renderHome(variant);
        fireEvent.click(screen.getByText(item.title));
        expect(screen.getByTitle('返回首頁概覽')).toBeInTheDocument();
        fireEvent.click(screen.getByTitle('資料庫原理 · 10:00-11:00'));
        expect(screen.queryByTitle('返回首頁概覽')).not.toBeInTheDocument();
        if (variant === 'C') {
            expect(actions.onOpenCourse).toHaveBeenCalledWith('db');
            expect(actions.onPickCourse).not.toHaveBeenCalled();
            expect(screen.getByText(item.title)).toBeInTheDocument();
        } else {
            expect(actions.onPickCourse).toHaveBeenCalledWith('db');
            expect(actions.onOpenCourse).not.toHaveBeenCalled();
            expect(await screen.findByTitle('索引入門')).toBeInTheDocument();
        }
    });

    it.each(['A', 'B'] as const)('%s routes edit, RSS setup, AI and lecture actions to the selected course', async (variant) => {
        const actions = await renderHome(variant);
        fireEvent.click(screen.getByTitle('資料庫原理 · 10:00-11:00'));
        const lecture = await screen.findByTitle('索引入門');
        fireEvent.click(screen.getByRole('button', { name: '編輯課程' }));
        expect(actions.onEditCourse).toHaveBeenNthCalledWith(1, 'db');
        fireEvent.click(screen.getByRole('button', { name: /課程公告 RSS/ }));
        expect(actions.onEditCourse).toHaveBeenNthCalledWith(2, 'db');
        fireEvent.click(screen.getByRole('button', { name: '詢問課程 AI' }));
        expect(actions.onAskCourse).toHaveBeenCalledWith('db');
        fireEvent.click(lecture);
        expect(actions.onOpenLecture).toHaveBeenCalledWith('db', 'lecture-db');
        fireEvent.click(screen.getByRole('button', { name: '進課堂列表' }));
        expect(actions.onOpenCourse).toHaveBeenCalledWith('db');
    });
});
