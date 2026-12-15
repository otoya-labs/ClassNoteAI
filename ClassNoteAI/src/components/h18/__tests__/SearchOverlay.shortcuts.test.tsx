import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { keymapService } from '../../../services/keymapService';
import { globalSearchService } from '../../../services/globalSearchService';
import SearchOverlay from '../SearchOverlay';

vi.mock('../../../services/storageService', () => ({
    storageService: {
        listCourses: vi.fn(async () => []),
        listLectures: vi.fn(async () => []),
        getAppSettings: vi.fn(async () => null),
    },
}));

afterEach(() => {
    keymapService.__reset();
    globalSearchService.invalidate();
    vi.unstubAllGlobals();
});

it.each([
    ['Win32', 'Ctrl+H', 'Ctrl+N', 'Ctrl+,'],
    ['MacIntel', '⌘H', '⌘N', '⌘,'],
])('displays the active shortcuts for %s without confusing the tutor page and dock', async (
    platform, home, addCourse, settings,
) => {
    vi.stubGlobal('navigator', { platform });
    const onAction = vi.fn();
    render(<SearchOverlay open onClose={vi.fn()} onAction={onAction} />);
    expect(await screen.findByText(home)).toBeInTheDocument();
    expect(screen.getByText(addCourse)).toBeInTheDocument();
    expect(screen.getByText(settings)).toBeInTheDocument();
    const tutor = screen.getByRole('button', { name: /開啟 AI 助教/ });
    expect(within(tutor).queryByText(keymapService.getDisplayLabel('toggleAiDock'))).toBeNull();
    fireEvent.click(tutor);
    expect(onAction).toHaveBeenCalledWith({ kind: 'open-ai' });
});

it('reflects changes to custom bindings while a filtered result remains open', async () => {
    vi.stubGlobal('navigator', { platform: 'Win32' });
    keymapService.set('newCourse', 'Mod+Shift+C');
    render(<SearchOverlay open onClose={vi.fn()} onAction={vi.fn()} />);
    expect(await screen.findByText('Ctrl+Shift+C')).toBeInTheDocument();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'add course' } });
    await screen.findByRole('button', { name: /新增課程/ });
    await act(() => keymapService.set('newCourse', 'Mod+Shift+X'));
    expect(screen.getByText('Ctrl+Shift+X')).toBeInTheDocument();
    expect(screen.queryByText('Ctrl+Shift+C')).toBeNull();
    expect(screen.queryByText('回到首頁')).toBeNull();
});
