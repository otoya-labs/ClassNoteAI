import { act, fireEvent, render, screen } from '@testing-library/react';
import { fetch as http } from '@tauri-apps/plugin-http';
import { openUrl } from '@tauri-apps/plugin-opener';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { authService } from '../../../services/authService';
import { __resetInboxCache, getInboxState } from '../../../services/inboxStateService';
import HomeLayout, { type HomeVariant } from '../HomeLayout';

vi.mock('../useAppSettings', () => ({
    useAppSettings: () => ({
        settings: { integrations: { canvas: { calendar_rss: 'https://example.test/demo.ics' } } },
    }),
}));

const uid = 'event-assignment-42';
const assignment = 'Practice database keys';
const url = 'https://example.test/courses/222/assignments/42';
const course = { id: 'db', title: 'CS 101', user_id: 'demo', canvas_course_id: '222', created_at: '2026-01-01' };

function mount(date: string, variant: HomeVariant = 'A') {
    // A different course on the same feed must never be matched by name.
    const body = [
        'BEGIN:VCALENDAR', 'VERSION:2.0',
        'BEGIN:VEVENT', 'UID:' + uid, 'SUMMARY:' + assignment + ' [Databases]',
        'DESCRIPTION:Explain why IDs are unique.', 'DTSTART;VALUE=DATE:' + date, 'URL:' + url, 'END:VEVENT',
        'BEGIN:VEVENT', 'UID:event-assignment-43', 'SUMMARY:Unpaired [CS 101]',
        'DTSTART;VALUE=DATE:' + date, 'URL:https://example.test/courses/111/assignments/43', 'END:VEVENT',
        'END:VCALENDAR',
    ].join('\r\n');
    vi.mocked(http).mockImplementation(async () => new Response(body));
    const open = vi.fn();
    render(<HomeLayout courses={[course]} selectedCourse={null} variant={variant}
        onEditCourse={vi.fn()} onAskCourse={vi.fn()} onPickCourse={vi.fn()}
        onOpenCourse={open} onOpenLecture={vi.fn()} />);
    return open;
}

beforeEach(async () => {
    localStorage.clear();
    __resetInboxCache();
    await authService.setCurrentUser('demo');
    vi.setSystemTime(new Date(2026, 11, 14, 19, 30));
});
afterEach(() => {
    vi.useRealTimers();
    __resetInboxCache();
    vi.mocked(http).mockReset();
});

const click = (name: RegExp) => fireEvent.click(screen.getByRole('button', { name }));

it.each(['A', 'B', 'C'] as const)('pairs an ICS item and snoozes, completes and restores it from preview in layout %s', async variant => {
    const open = mount('20261215', variant);
    await screen.findByText(assignment);
    expect(screen.queryByText('Unpaired')).toBeNull();
    expect(screen.getByTitle('待辦 · 1')).toBeInTheDocument();
    fireEvent.click(screen.getByText(assignment));
    expect(screen.getByRole('heading', { name: assignment })).toBeInTheDocument();
    click(/進這門課/);
    expect(open).toHaveBeenCalledWith('db');
    expect(openUrl).not.toHaveBeenCalled();
    click(/在 Canvas 開啟/);
    expect(openUrl).toHaveBeenCalledWith(url);
    click(/⏰ 推遲/);
    fireEvent.click(screen.getByRole('menuitem', { name: /1 小時/ }));
    expect(getInboxState(uid)).toMatchObject({ state: 'snoozed', snoozedUntil: Date.now() + 3600000 });
    click(/已推遲 · 1/);
    fireEvent.click(await screen.findByText(assignment));
    click(/↶ 還原/);
    expect(getInboxState(uid).state).toBe('pending');
    click(/✓ 完成/);
    __resetInboxCache();
    expect(getInboxState(uid).state).toBe('done');
    click(/已完成 · 1/);
    fireEvent.click(await screen.findByText(assignment));
    click(/↶ 還原/);
    click(/← 返回/);
    click(/待辦 · 1/);
    expect(await screen.findByText(assignment)).toBeInTheDocument();
    expect(getInboxState(uid).state).toBe('pending');
    expect(vi.mocked(http).mock.calls.every(([, options]) => options?.method === 'GET')).toBe(true);
});

it('keeps a deadline in the 30-day inbox horizon visible if it is later than this week', async () => {
    mount('20261226');
    await screen.findByTitle('待辦 · 1');
    expect(screen.getByText(assignment)).toBeVisible();
    click(/作業 · 1/);
    expect(screen.getByText(assignment)).toBeVisible();
});

it('labels tomorrow’s all-day assignment by local date even after noon', async () => {
    mount('20261215');
    await screen.findByText(assignment);
    expect(screen.getByRole('button', { name: /Practice database keys/ })).toHaveTextContent('明天');
    fireEvent.click(screen.getByText(assignment));
    expect(screen.getByText('截止：明天 整天')).toBeVisible();
});

it('wakes up a snoozed item after an hour while the page remains open', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(new Date(2026, 11, 14, 19, 30));
    mount('20261214');
    await screen.findByText(assignment);
    expect(screen.getByRole('button', { name: /Practice database keys/ })).toHaveTextContent('今天 整天');
    fireEvent.click(screen.getByText(assignment));
    click(/⏰ 推遲/);
    fireEvent.click(screen.getByRole('menuitem', { name: /1 小時/ }));
    act(() => { vi.advanceTimersByTime(59 * 60000); });
    expect(screen.queryByText(assignment)).toBeNull();
    act(() => { vi.advanceTimersByTime(60000); });
    expect(screen.getByText(assignment)).toBeVisible();
    expect(getInboxState(uid).state).toBe('pending');
});
