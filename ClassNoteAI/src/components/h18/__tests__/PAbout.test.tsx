import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PAbout } from '../ProfilePanes';

const { checkForUpdates, openUrl } = vi.hoisted(() => ({
    checkForUpdates: vi.fn(),
    openUrl: vi.fn(),
}));

vi.mock('../useAppSettings', () => ({
    useAppSettings: () => ({ settings: {}, update: vi.fn() }),
}));
vi.mock('@tauri-apps/api/app', () => ({ getVersion: async () => '0.7.1' }));
vi.mock('@tauri-apps/plugin-opener', () => ({ openUrl }));
vi.mock('../../../services/updateService', () => ({ updateService: { checkForUpdates } }));

afterEach(() => {
    vi.clearAllMocks();
});

describe('About page updates', () => {
    it('opens the download page for the detected prerelease', async () => {
        checkForUpdates.mockResolvedValueOnce({ available: true, version: '0.8.0-beta.2' });
        render(<PAbout />);
        fireEvent.click(screen.getByRole('button', { name: '檢查更新' }));
        fireEvent.click(await screen.findByRole('button', { name: '前往下載頁' }));
        await waitFor(() => expect(openUrl).toHaveBeenCalledWith(
            'https://github.com/otoya-labs/ClassNoteAI/releases/tag/v0.8.0-beta.2',
        ));
    });

    it('shows a Tauri error when the manifest cannot be fetched', async () => {
        checkForUpdates.mockRejectedValueOnce('HTTP 404');
        render(<PAbout />);
        fireEvent.click(screen.getByRole('button', { name: '檢查更新' }));
        expect(await screen.findByText('檢查失敗：HTTP 404')).toBeInTheDocument();
        expect(screen.queryByText('已是最新版本')).toBeNull();
    });
});
