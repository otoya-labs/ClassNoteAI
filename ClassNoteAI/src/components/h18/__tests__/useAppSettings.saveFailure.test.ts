import { act, renderHook, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { AppSettings } from '../../../types';
import { toastService } from '../../../services/toastService';
import { useAppSettings } from '../useAppSettings';

const { getAppSettings, saveAppSettings } = vi.hoisted(() => ({
    getAppSettings: vi.fn(),
    saveAppSettings: vi.fn(),
}));

vi.mock('../../../services/storageService', () => ({
    storageService: { getAppSettings, saveAppSettings },
}));

// saveAppSettings can reject the whole row (credential store + database
// both unavailable). A non-translation change used to roll back silently.
it('tells the user when a non-translation setting could not be saved, and rolls it back', async () => {
    const original = { theme: 'light' } as unknown as AppSettings;
    getAppSettings.mockResolvedValue(original);
    saveAppSettings.mockRejectedValue(new Error('無法儲存設定'));
    const errorToast = vi.spyOn(toastService, 'error');
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const { result } = renderHook(() => useAppSettings());
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(async () => result.current.update({ theme: 'dark' } as unknown as Partial<AppSettings>));

    expect(errorToast).toHaveBeenCalledWith('設定未儲存', '請重試。');
    expect((result.current.settings as unknown as { theme: string }).theme).toBe('light');
});
