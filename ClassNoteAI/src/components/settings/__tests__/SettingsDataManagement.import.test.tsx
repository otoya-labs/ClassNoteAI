/**
 * The import result must not read as a plain success when the import
 * reported problems (e.g. an imported API key that could not be stored).
 */
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import SettingsDataManagement from '../SettingsDataManagement';
import { storageService } from '../../../services/storageService';

afterEach(() => vi.restoreAllMocks());

function importWith(result: { imported: number; errors: string[] }) {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    vi.spyOn(storageService, 'importDataFromFile').mockResolvedValue(result);
    render(<SettingsDataManagement />);
    fireEvent.click(screen.getByRole('button', { name: /導入備份/ }));
}

it('shows what went wrong when the import reported problems', async () => {
    importWith({ imported: 2, errors: ['備份裡的 Google 翻譯 API 金鑰沒有存好'] });
    const status = await screen.findByText(/已導入 2 個課程/);
    expect(status.textContent).toContain('1 個問題');
    expect(status.textContent).toContain('備份裡的 Google 翻譯 API 金鑰沒有存好');
    expect(status.textContent).not.toContain('成功');
});

it('says success only when there were no problems', async () => {
    importWith({ imported: 2, errors: [] });
    expect(await screen.findByText('成功導入 2 個課程')).toBeInTheDocument();
});
