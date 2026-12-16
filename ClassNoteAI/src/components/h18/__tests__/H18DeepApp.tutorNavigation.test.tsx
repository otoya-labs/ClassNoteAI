import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { authService } from '../../../services/authService';
import { storageService } from '../../../services/storageService';
import * as platform from '../../../utils/platform';
import H18DeepApp from '../H18DeepApp';

vi.mock('../H18TopBar', () => ({
    default: ({ onToggleTheme }: { onToggleTheme: () => void }) =>
        <button onClick={onToggleTheme}>Theme</button>,
}));
vi.mock('../HomeLayout', () => ({
    default: ({ onOpenLecture }: { onOpenLecture: (course: string, id: string) => void }) =>
        <button onClick={() => onOpenLecture('a', 'first')}>Review</button>,
}));
vi.mock('../CourseDetailPage', () => ({ default: () => <div>Course details</div> }));
vi.mock('../H18ReviewPage', () => ({ default: () => <div>Review details</div> }));
vi.mock('../NotesLibrary', () => ({ default: () => null }));
vi.mock('../ProfilePage', () => ({ default: () => null }));
vi.mock('../CourseEditPage', () => ({ default: () => null }));
vi.mock('../AddCourseDialog', () => ({ default: () => null }));
vi.mock('../SearchOverlay', () => ({ default: () => null }));
vi.mock('../useAggregatedCanvasInbox', () => ({ useAggregatedCanvasInbox: () => ({ items: [] }) }));

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    localStorage.clear();
    document.documentElement.classList.remove('dark');
});

async function mount() {
    await authService.setCurrentUser('Demo');
    vi.spyOn(storageService, 'listCourses').mockResolvedValue([
        { id: 'a', title: 'CS 101' }, { id: 'b', title: 'CS 201' },
    ] as Awaited<ReturnType<typeof storageService.listCourses>>);
    vi.spyOn(storageService, 'getLecture').mockResolvedValue({
        id: 'first', course_id: 'a', title: 'Keys',
    } as Awaited<ReturnType<typeof storageService.getLecture>>);
    vi.spyOn(storageService, 'getAppSettings').mockResolvedValue({
        theme: 'light', appearance: { themeMode: 'light', layout: 'C' },
    } as Awaited<ReturnType<typeof storageService.getAppSettings>>);
    render(<H18DeepApp />);
    await screen.findByRole('button', { name: 'CS 101' });
}

const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const toggleDock = () => fireEvent.keyDown(window, {
    key: 'j', code: 'KeyJ', ctrlKey: platform.getPlatform() !== 'macos', metaKey: platform.getPlatform() === 'macos',
});

it.each(['macos', 'windows'] as const)('keeps lecture, course and global navigation distinct on %s', async os => {
    vi.spyOn(platform, 'getPlatform').mockReturnValue(os);
    await mount();
    expect(screen.getByRole('button', { name: 'CS 101' }).textContent).toBe('101');
    expect(screen.getByRole('button', { name: 'CS 201' }).textContent).toBe('201');
    click('Review');
    click('AI 助教');
    await screen.findByText('CS 101 · Keys');
    screen.getByText(/課堂對話 ·/);
    click(/返回/);
    screen.getByText('Review details');
    click('CS 201');
    toggleDock();
    click(/全螢幕/);
    screen.getByText(/課程對話 ·/);
    screen.getByText('CS 201');
    toggleDock();
    expect(screen.queryByText(/全螢幕/)).toBeNull();
    click(/返回/);
    screen.getByText('Course details');
    click('首頁');
    toggleDock();
    click(/全螢幕/);
    screen.getByText(/全域對話 ·/);
    expect(screen.queryByText('CS 101 · Keys')).toBeNull();
});

it('carries a private lecture draft both ways without putting it in other courses or history', async () => {
    await mount();
    click('Review');
    toggleDock();
    const draft = '請用剛才的學生資料表解釋外鍵。';
    fireEvent.change(screen.getByRole('textbox'), { target: { value: draft } });
    click(/全螢幕/);
    expect(screen.getByRole('textbox')).toHaveValue(draft);
    expect(screen.getByText(/課堂對話 · 0/)).toBeVisible();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: draft + '請舉例。' } });
    click(/返回/);
    toggleDock();
    expect(screen.getByRole('textbox')).toHaveValue(draft + '請舉例。');
    expect(JSON.stringify(localStorage)).not.toContain(draft);
    toggleDock();
    click('CS 201');
    toggleDock();
    expect(screen.getByRole('textbox')).toHaveValue('');
});

it('updates the boot theme preference without resetting layout', async () => {
    const save = vi.spyOn(storageService, 'saveAppSettings').mockResolvedValue();
    await mount();
    click('Theme');
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({
        theme: 'dark', appearance: { themeMode: 'dark', layout: 'C' },
    })));
});
