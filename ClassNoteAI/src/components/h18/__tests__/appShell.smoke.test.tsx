/**
 * Smoke test of the signed-in shell with the real pages (nothing under
 * H18DeepApp is mocked): every route must mount, and the demo path
 * "create course → create lecture → recording page → home" must complete.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { installFakeBackend } from '../../../test/fakeBackend';
import { authService } from '../../../services/authService';
import { recordingSessionService } from '../../../services/recordingSessionService';
import { confirmService } from '../../../services/confirmService';
import ErrorBoundary from '../../ErrorBoundary';
import H18DeepApp from '../H18DeepApp';
import { AuthProvider } from '../../../contexts/AuthContext';

let backend: ReturnType<typeof installFakeBackend>;

beforeEach(async () => {
    backend = installFakeBackend();
    await authService.setCurrentUser('student');
});
afterEach(() => {
    recordingSessionService.reset();
    if (confirmService.current()) confirmService.dismiss();
});

const mount = () => render(<ErrorBoundary><AuthProvider><H18DeepApp /></AuthProvider></ErrorBoundary>);
const rail = () => within(screen.getByRole('navigation', { name: '主導覽' }));
const goTo = (name: string) => fireEvent.click(rail().getByRole('button', { name }));
const noCrash = () => expect(screen.queryByText('出了點問題')).toBeNull();

it('mounts every main route without crashing', async () => {
    const error = vi.spyOn(console, 'error');
    mount();
    goTo('知識庫');
    noCrash();
    goTo('個人頁');
    noCrash();
    goTo('AI 助教');
    noCrash();
    goTo('首頁');
    fireEvent.click(screen.getByRole('button', { name: '搜尋' }));
    noCrash();
    expect(error.mock.calls.filter(call => String(call[0]).includes('[ErrorBoundary]'))).toEqual([]);
    error.mockRestore();
});

it('creates a course and a lecture, opens the recording page without starting the mic, and returns home', async () => {
    const start = vi.spyOn(recordingSessionService, 'start');
    mount();
    goTo('新增課程');
    const dialog = within(screen.getByRole('dialog', { name: '新增課程' }));
    fireEvent.change(dialog.getByPlaceholderText('例：計算機網路'),
        { target: { value: '作業系統' } });
    fireEvent.click(dialog.getByRole('button', { name: /建立/ }));

    // lands on the new course
    fireEvent.click(await screen.findByRole('button', { name: '新增 →' }));
    const record = await screen.findByRole('button', { name: /開始錄音/ });
    await waitFor(() => expect(record).toBeEnabled());
    expect(screen.getByRole('button', { name: /結束 · 儲存/ })).toBeDisabled();
    expect(start).not.toHaveBeenCalled();
    expect([...backend.courses.values()].map(c => c.title)).toEqual(['作業系統']);
    expect([...backend.lectures.values()].map(l => l.status)).toEqual(['draft']);

    goTo('首頁');
    await waitFor(() => expect(screen.queryByRole('button', { name: /開始錄音/ })).toBeNull());
    expect(rail().getByRole('button', { name: '作業系統' })).toBeInTheDocument();
    noCrash();
});

it('search: Esc closes it, Enter opens the chosen course from any page', async () => {
    const stamps = { created_at: '2026-12-14T18:00:00Z', updated_at: '2026-12-14T18:00:00Z' };
    backend.courses.set('db', { id: 'db', title: 'Databases', ...stamps });
    mount();
    goTo('知識庫');
    const openSearch = () => fireEvent.click(screen.getByRole('button', { name: '搜尋' }));
    const palette = () => screen.queryByRole('dialog', { name: '搜尋' });
    openSearch();
    fireEvent.keyDown(within(palette()!).getByRole('textbox'), { key: 'Escape' });
    expect(palette()).toBeNull();
    openSearch();
    const input = within(palette()!).getByRole('textbox');
    fireEvent.change(input, { target: { value: 'Datab' } });
    await within(palette()!).findByText('Databases');
    fireEvent.keyDown(input, { key: 'Enter' });
    await screen.findByRole('button', { name: '新增 →' });
    expect(palette()).toBeNull();
});
