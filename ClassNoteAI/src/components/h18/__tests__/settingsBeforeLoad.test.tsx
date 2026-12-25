/**
 * A setting changed before the stored settings have loaded used to be dropped
 * without a message (issue #14). These use the real hook with a slow load.
 */
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AppSettings } from '../../../types';
import { toastService } from '../../../services/toastService';
import { PAbout, PAppearance, PAudio, PCloud, PIntegrations, PTranslate } from '../ProfilePanes';
import { useAppSettings } from '../useAppSettings';

const { getAppSettings, saveAppSettings } = vi.hoisted(() => ({
    getAppSettings: vi.fn(),
    saveAppSettings: vi.fn(),
}));

vi.mock('../../../services/storageService', () => ({
    storageService: { getAppSettings, saveAppSettings, listCourses: vi.fn(async () => []) },
}));
vi.mock('@tauri-apps/api/app', () => ({ getVersion: async () => '0.7.4' }));

const stored = {
    theme: 'light',
    appearance: { layout: 'B', themeMode: 'light' },
    updates: { autoDownload: false, channel: 'stable' },
    subtitle: { font_size: 18, font_color: '#ff0', background_opacity: 0.3, position: 'top', display_mode: 'zh' },
    integrations: { canvas: { calendar_rss: 'https://c.test/old.ics', ignored_course_ids: ['101', '102'] } },
} as unknown as AppSettings;

let finishLoading: (settings: AppSettings) => void;

beforeEach(() => {
    saveAppSettings.mockResolvedValue(undefined);
    const load = new Promise<AppSettings>((resolve) => { finishLoading = resolve; });
    getAppSettings.mockReturnValue(load);
});
afterEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
});

it('does not take an update channel until the settings have loaded, then saves it', async () => {
    render(<PAbout />);
    const channel = screen.getByRole('combobox');
    expect(channel).toBeDisabled();

    await act(async () => finishLoading(stored));
    await waitFor(() => expect(channel).toBeEnabled());
    fireEvent.change(channel, { target: { value: 'alpha' } });
    await waitFor(() => expect(saveAppSettings).toHaveBeenCalledWith(
        expect.objectContaining({ updates: { autoDownload: false, channel: 'alpha' } }),
    ));
});

const panes: [string, () => JSX.Element][] = [
    ['PAbout', () => <PAbout />],
    ['PAudio', () => <PAudio />],
    ['PTranslate', () => <PTranslate />],
    ['PCloud', () => <PCloud />],
    ['PIntegrations', () => <PIntegrations />],
    ['PAppearance', () => <PAppearance effectiveTheme="light" onToggleTheme={vi.fn()} applyTheme={vi.fn()} />],
];
/** Lists, text fields, switches and choices. Plain buttons are not settings. */
const settingControls = (page: HTMLElement) =>
    [...page.querySelectorAll<HTMLElement>('select, input, [aria-pressed], [class*="segBtn"], [class*="layoutCard_"]')];
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

it.each(panes)('%s: no setting can be changed before the stored ones have loaded', async (_name, pane) => {
    const { container } = render(pane());
    const controls = settingControls(container);
    expect(controls.length).toBeGreaterThan(0);
    for (const control of controls) expect(control).toBeDisabled();
    await act(async () => finishLoading(stored));
    for (const control of settingControls(container)) expect(control).toBeEnabled();
});

it.each(panes)('%s: a failed first load keeps the settings locked, says so and can be repeated', async (_name, pane) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    getAppSettings.mockRejectedValueOnce(new Error('database is busy')).mockResolvedValue(stored);
    const { container } = render(pane());
    expect(await screen.findByText(/讀不到已存的設定/)).toBeInTheDocument();
    for (const control of settingControls(container)) expect(control).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '重新讀取' }));
    await waitFor(() => expect(screen.queryByText(/讀不到已存的設定/)).toBeNull());
    for (const control of settingControls(container)) expect(control).toBeEnabled();
    expect(saveAppSettings).not.toHaveBeenCalled();
});

it('keeps the other caption settings when only the size changes after a failed first load', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    getAppSettings.mockRejectedValueOnce(new Error('database is busy')).mockResolvedValue(stored);
    render(<PAudio />);
    const size = () => screen.getAllByRole<HTMLSelectElement>('combobox')
        .find((list) => [...list.options].some((option) => /標準/.test(option.text)))!;
    await settle();
    // Even an event that gets past the disabled state must not store defaults.
    fireEvent.change(size(), { target: { value: [...size().options].find((o) => o.value !== size().value)!.value } });
    await settle();
    expect(saveAppSettings).not.toHaveBeenCalled();
    await waitFor(() => expect(size()).toBeEnabled());
    fireEvent.change(size(), { target: { value: [...size().options].find((o) => o.value !== size().value)!.value } });
    await waitFor(() => expect(saveAppSettings).toHaveBeenCalledOnce());
    const { font_size, ...others } = saveAppSettings.mock.calls[0][0].subtitle;
    expect(font_size).not.toBe(18);
    expect(others).toEqual({ font_color: '#ff0', background_opacity: 0.3, position: 'top', display_mode: 'zh' });
});

it('keeps the ignored courses when the Canvas link changes after a failed first load', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    getAppSettings.mockRejectedValueOnce(new Error('database is busy')).mockResolvedValue(stored);
    const { container } = render(<PIntegrations />);
    await settle();
    const link = () => container.querySelector('input')!;
    fireEvent.change(link(), { target: { value: 'https://c.test/new.ics' } });
    await settle();
    expect(saveAppSettings).not.toHaveBeenCalled();
    await waitFor(() => expect(link()).toBeEnabled());
    fireEvent.change(link(), { target: { value: 'https://c.test/new.ics' } });
    await waitFor(() => expect(saveAppSettings).toHaveBeenCalledOnce());
    expect(saveAppSettings.mock.calls[0][0].integrations.canvas).toMatchObject({
        calendar_rss: 'https://c.test/new.ics', ignored_course_ids: ['101', '102'],
    });
});

it('leaves the buttons that are not settings usable while the settings load', () => {
    render(<PAbout />);
    for (const name of ['檢查更新', '顯示位置', '開啟', '重置', '前往', '開啟說明']) {
        expect(screen.getByRole('button', { name })).toBeEnabled();
    }
});

it('saves a change made elsewhere before the load, and keeps the stored values next to it', async () => {
    const { result } = renderHook(() => useAppSettings());
    let saved: Promise<void>;
    act(() => {
        saved = result.current.update((now) => ({ appearance: { ...now.appearance, themeMode: 'dark' } }));
    });
    expect(saveAppSettings).not.toHaveBeenCalled();

    await act(async () => { finishLoading(stored); await saved; });
    expect(saveAppSettings).toHaveBeenCalledWith({
        ...stored,
        appearance: { layout: 'B', themeMode: 'dark' },
    });
});

it.each([
    ['an object made without the stored settings', { theme: 'dark' }],
    ['a change that needs them', () => ({ theme: 'dark' })],
])('says so when the settings cannot be loaded: %s', async (_name, change) => {
    getAppSettings.mockRejectedValue(new Error('database is busy'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errorToast = vi.spyOn(toastService, 'error').mockReturnValue(1);
    const { result } = renderHook(() => useAppSettings());
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(async () => result.current.update(change as Partial<AppSettings>));
    expect(saveAppSettings).not.toHaveBeenCalled();
    expect(errorToast).toHaveBeenCalledWith('設定未儲存', expect.any(String));
});
