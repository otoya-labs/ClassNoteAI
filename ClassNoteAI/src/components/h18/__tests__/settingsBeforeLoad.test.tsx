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
    updates: { autoCheck: false, channel: 'stable' },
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
        expect.objectContaining({ updates: { autoCheck: false, channel: 'alpha' } }),
    ));
});

it.each([
    ['PAbout', () => <PAbout />],
    ['PAudio', () => <PAudio />],
    ['PTranslate', () => <PTranslate />],
    ['PCloud', () => <PCloud />],
    ['PIntegrations', () => <PIntegrations />],
    ['PAppearance', () => <PAppearance effectiveTheme="light" onToggleTheme={vi.fn()} applyTheme={vi.fn()} />],
])('%s: no control can be used before the settings have loaded', async (_name, pane) => {
    const { container } = render(pane());
    const controls = [...container.querySelectorAll<HTMLElement>('button, select, input')];
    expect(controls.length).toBeGreaterThan(0);
    for (const control of controls) expect(control).toBeDisabled();
    await act(async () => finishLoading(stored));
    await waitFor(() => expect(controls.some((control) => !control.matches(':disabled'))).toBe(true));
});

it('saves a change made elsewhere before the load, and keeps the stored values next to it', async () => {
    const { result } = renderHook(() => useAppSettings());
    let saved: Promise<void>;
    act(() => { saved = result.current.update({ appearance: { themeMode: 'dark' } }); });
    expect(saveAppSettings).not.toHaveBeenCalled();

    await act(async () => { finishLoading(stored); await saved; });
    expect(saveAppSettings).toHaveBeenCalledWith({
        ...stored,
        appearance: { layout: 'B', themeMode: 'dark' },
    });
});

it('says so when the settings cannot be loaded, instead of dropping the change', async () => {
    getAppSettings.mockRejectedValue(new Error('database is busy'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errorToast = vi.spyOn(toastService, 'error').mockReturnValue(1);
    const { result } = renderHook(() => useAppSettings());
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(async () => result.current.update({ theme: 'dark' }));
    expect(saveAppSettings).not.toHaveBeenCalled();
    expect(errorToast).toHaveBeenCalledWith('設定未儲存', '請重試。');
});
