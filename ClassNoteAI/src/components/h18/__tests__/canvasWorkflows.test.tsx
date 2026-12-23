import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { fetch as http } from '@tauri-apps/plugin-http';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { authService } from '../../../services/authService';
import { fetchAnnouncementsFeed, fetchCalendarFeed, parseAnnouncementsAtom, parseCalendarIcs } from '../../../services/canvasFeedService';
import { clearCanvasCache, loadCanvasCache, saveCanvasCache, useCanvasFeed } from '../../../services/canvasCacheService';
import type { Course } from '../../../types';
import CanvasPairingWizard from '../CanvasPairingWizard';
import { useAggregatedCanvasInbox } from '../useAggregatedCanvasInbox';

const canvas = vi.hoisted(() => ({ calendar_rss: '' }));
vi.mock('../useAppSettings', () => ({ useAppSettings: () => ({ settings: { integrations: { canvas } } }) }));

const course: Course = {
    id: 'cs', user_id: 'student', title: '網路', is_deleted: false,
    created_at: '2026-12-14T18:00:00Z', updated_at: '2026-12-14T18:00:00Z',
};
const atom = `<?xml version="1.0"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Networks &amp; Protocols Announcements Feed</title>
  <id>https://example.test/courses/123</id>
  <entry xml:lang="en">
    <title>Announcement: TCP &amp; UDP</title><id>post-1</id>
    <author><name>TA</name></author><updated>2026-12-14T12:00:00Z</updated>
    <link rel="alternate" href="https://example.test/courses/123/post?a=1&amp;b=2"/>
    <content type="html">&lt;p&gt;See chapter 2.&lt;/p&gt;</content>
  </entry>
</feed>`;
const ics = `BEGIN:VCALENDAR
VERSION:2.0
BEGIN:VEVENT
UID:event-assignment-1
SUMMARY:Worksheet [Net
 works]
DTSTART;VALUE=DATE:20261214
URL:https://example.test/courses/123/assignments/1
END:VEVENT
BEGIN:VEVENT
UID:event-quiz-2
SUMMARY:Review [Math]
DTSTART;TZID=America/Los_Angeles:20261216T113000
URL:https://example.test/calendar?include_contexts%5B%5D=course_456
END:VEVENT
END:VCALENDAR`.replace(/\n/g, '\r\n');

beforeEach(async () => {
    await authService.setCurrentUser('student');
    canvas.calendar_rss = '';
});
afterEach(() => { vi.useRealTimers(); });

it('parses Atom metadata, nested authors, XML entities and encoded HTML', () => {
    const feed = parseAnnouncementsAtom(atom);
    expect(feed.courseFullTitle).toBe('Networks & Protocols');
    expect(feed.canvasCourseId).toBe('123');
    expect(feed.announcements[0]).toMatchObject({
        title: 'TCP & UDP', author: 'TA', contentText: 'See chapter 2.',
        link: 'https://example.test/courses/123/post?a=1&b=2', publishedAt: '2026-12-14T12:00:00Z',
    });
});

it('imports folded iCalendar events and pairs or creates each course once', async () => {
    const feed = parseCalendarIcs(ics);
    expect(feed.events[0]).toMatchObject({ type: 'assignment', isAllDay: true, startAt: '2026-12-14' });
    expect(feed.events[1]).toMatchObject({ type: 'quiz', startAt: '2026-12-16T19:30:00.000Z' });
    const commit = vi.fn().mockResolvedValue(undefined);
    const close = vi.fn();
    render(<CanvasPairingWizard canvasCourses={feed.courses} localCourses={[course]}
        ignoredCourseIds={[]} onCommit={commit} onClose={close} />);
    const pair = screen.getAllByRole('tab', { name: /對應/ });
    fireEvent.click(pair[0]);
    expect(pair[1]).toBeDisabled();
    fireEvent.click(screen.getAllByRole('tab', { name: /新建/ })[1]);
    const title = screen.getByDisplayValue('Math');
    const apply = screen.getByRole('button', { name: /套用變更/ });
    fireEvent.change(title, { target: { value: ' ' } });
    expect(apply).toBeDisabled();
    fireEvent.change(title, { target: { value: '數學' } });
    fireEvent.click(apply);
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(commit).toHaveBeenCalledWith({
        pairExisting: [{ localCourseId: 'cs', canvasCourseId: '123' }],
        createNew: [{ title: '數學', canvasCourseId: '456' }], ignore: [],
    });
});

it('rejects login pages and keeps private feed URLs out of errors', async () => {
    const url = 'https://example.test/feeds/private-id';
    for (const fetcher of [fetchCalendarFeed, fetchAnnouncementsFeed]) {
        vi.mocked(http).mockResolvedValueOnce(new Response('<html><body>Sign in</body></html>'));
        await expect(fetcher(url)).rejects.toThrow('無法辨識');
        vi.mocked(http).mockResolvedValueOnce(new Response('', { status: 403 }));
        await expect(fetcher(url)).rejects.toThrow(/^Canvas feed HTTP 403$/);
        // Every attempt of the retried GET fails.
        for (let i = 0; i < 3; i++) vi.mocked(http).mockRejectedValueOnce(new Error(url));
        await expect(fetcher(url)).rejects.toThrow(/^無法連線至 Canvas/);
    }
});

it('merges announcements and all-day assignments into today, then removes unsubscribed feeds', async () => {
    vi.setSystemTime(new Date(2026, 11, 14, 14));
    canvas.calendar_rss = 'https://example.test/test.ics';
    const paired = { ...course, canvas_course_id: '123', syllabus_info: { canvas_announcements_rss: 'https://example.test/test.atom' } };
    vi.mocked(http).mockResolvedValueOnce(new Response(ics)).mockResolvedValueOnce(new Response(atom));
    const { result, rerender } = renderHook((courses: Course[]) => useAggregatedCanvasInbox(courses),
        { initialProps: [paired] as Course[] });
    await waitFor(() => expect(result.current.items).toHaveLength(2));
    expect(result.current.items[0]).toMatchObject({ group: 'today', title: 'Worksheet', when: new Date(2026, 11, 14) });
    expect(result.current.items[1]).toMatchObject({ group: 'ann', title: 'TCP & UDP' });
    canvas.calendar_rss = '';
    rerender([{ ...course, canvas_course_id: '123' }]);
    expect(result.current.items).toHaveLength(0);
    expect(result.current.isFetching).toBe(false);
});

it('ignores late responses when changing courses and clears disabled subscriptions', async () => {
    let finish!: (value: string) => void;
    const old = new Promise<string>(resolve => { finish = resolve; });
    saveCanvasCache('announcements:b', 'B cached');
    const { result, rerender } = renderHook(({ id, disabled }) =>
        useCanvasFeed('announcements:' + id, () => id === 'a' ? old : Promise.resolve('B'), { disabled }),
    { initialProps: { id: 'a', disabled: false } });
    rerender({ id: 'b', disabled: false });
    expect(result.current.data).toBe('B cached');
    await waitFor(() => expect(result.current.data).toBe('B'));
    await act(async () => { finish('A'); });
    expect(result.current.data).toBe('B');
    act(() => clearCanvasCache('announcements:b'));
    expect(result.current.data).toBeNull();
    rerender({ id: 'b', disabled: true });
    act(() => saveCanvasCache('announcements:b', 'B updates'));
    expect(result.current.data).toBeNull();
});

it('separates cache and fetch throttle between local accounts', async () => {
    const key = 'announcements:shared';
    const { result, rerender } = renderHook((value: string) => useCanvasFeed(key, async () => value),
        { initialProps: 'first account' });
    await waitFor(() => expect(result.current.data).toBe('first account'));
    await authService.setCurrentUser('second');
    rerender('second account');
    expect(result.current.data).toBeNull();
    await waitFor(() => expect(result.current.data).toBe('second account'));
    expect(loadCanvasCache(key)?.data).toBe('second account');
    await authService.setCurrentUser('student');
    expect(loadCanvasCache(key)?.data).toBe('first account');
});
