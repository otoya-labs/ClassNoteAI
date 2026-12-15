import { act, renderHook, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { AppSettings } from '../../../types';
import { useAppSettings } from '../useAppSettings';

const { getAppSettings, saveAppSettings } = vi.hoisted(() => ({
    getAppSettings: vi.fn(),
    saveAppSettings: vi.fn(),
}));

vi.mock('../../../services/storageService', () => ({
    storageService: { getAppSettings, saveAppSettings },
}));

it('can disable subtitle translation as the first setting on a new account', async () => {
    let persisted: AppSettings | null = null;
    getAppSettings.mockImplementation(async () => persisted);
    saveAppSettings.mockImplementation(async (settings: AppSettings) => {
        persisted = settings;
    });
    const { result } = renderHook(() => useAppSettings());
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(async () => result.current.update({ translation: { enabled: false } }));
    expect(saveAppSettings).toHaveBeenCalledWith(expect.objectContaining({
        translation: { enabled: false },
    }));
    expect(result.current.settings?.translation?.enabled).toBe(false);
});
