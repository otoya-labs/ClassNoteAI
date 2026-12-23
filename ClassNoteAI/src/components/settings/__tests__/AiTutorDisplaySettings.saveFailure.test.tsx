import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { toastService } from '../../../services/toastService';
import AiTutorDisplaySettings from '../AiTutorDisplaySettings';

const { getAppSettings, saveAppSettings } = vi.hoisted(() => ({
    getAppSettings: vi.fn(),
    saveAppSettings: vi.fn(),
}));

vi.mock('../../../services/storageService', () => ({
    storageService: { getAppSettings, saveAppSettings },
}));

// The radio used to stay on the new choice with only a console message
// when the save failed.
it('shows that the choice was not saved and puts the selection back', async () => {
    getAppSettings.mockResolvedValue({ aiTutor: { displayMode: 'floating' } });
    saveAppSettings.mockRejectedValue(new Error('無法儲存設定'));
    const errorToast = vi.spyOn(toastService, 'error');
    vi.spyOn(console, 'error').mockImplementation(() => {});

    render(<AiTutorDisplaySettings />);
    const radios = await screen.findAllByRole('radio') as HTMLInputElement[];
    const selected = radios.findIndex((r) => r.checked);
    const other = radios.findIndex((r) => !r.checked);
    expect(selected).toBeGreaterThanOrEqual(0);

    fireEvent.click(radios[other]);

    await waitFor(() => expect(errorToast).toHaveBeenCalledWith('設定未儲存', '請重試。'));
    const after = screen.getAllByRole('radio') as HTMLInputElement[];
    expect(after[selected].checked).toBe(true);
    expect(after[other].checked).toBe(false);
    expect(screen.queryByText('已保存')).toBeNull();
});
