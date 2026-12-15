import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PAbout, PAppearance } from '../ProfilePanes';
import { confirmService } from '../../../services/confirmService';
import { setupService } from '../../../services/setupService';
import { toastService } from '../../../services/toastService';
import { setMockInvokeResult } from '../../../test/setup';

const { checkForUpdates, openUrl, revealItemInDir, update } = vi.hoisted(() => ({
    checkForUpdates: vi.fn(),
    openUrl: vi.fn(),
    revealItemInDir: vi.fn(),
    update: vi.fn(),
}));

vi.mock('../useAppSettings', () => ({
    useAppSettings: () => ({ settings: { appearance: { density: 'compact', fontSize: 'large' } }, update }),
}));
vi.mock('@tauri-apps/api/app', () => ({ getVersion: async () => '0.7.1' }));
vi.mock('@tauri-apps/plugin-opener', () => ({ openUrl, revealItemInDir }));
vi.mock('../../../services/updateService', () => ({ updateService: { checkForUpdates } }));

afterEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
});

it('hides unsupported appearance controls while retaining stored preferences', () => {
    render(<PAppearance effectiveTheme="light" onToggleTheme={vi.fn()} applyTheme={vi.fn()} />);
    expect(screen.queryByText(/緊湊模式|基準字級|prefers-color-scheme|appearance\.themeMode/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '跟隨系統' }));
    expect(update).toHaveBeenCalledWith({
        appearance: { density: 'compact', fontSize: 'large', themeMode: 'system' },
    });
});

describe('About page updates', () => {
    it('allows startup checks and installation to be configured separately', () => {
        render(<PAbout />);
        expect(screen.getByText('更新通道')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: '啟動時自動安裝' })).toHaveAttribute('aria-pressed', 'true');
        expect(update).not.toHaveBeenCalled();
    });

    it('reveals the app directory with the granted opener permission and reports failures', async () => {
        const toast = vi.spyOn(toastService, 'error').mockReturnValue(1);
        setMockInvokeResult('get_app_data_dir', 'C:/test/classnoteai');
        render(<PAbout />);
        const button = screen.getByRole('button', { name: '顯示位置' });
        fireEvent.click(button);
        await waitFor(() => expect(revealItemInDir).toHaveBeenCalledWith('C:/test/classnoteai'));
        revealItemInDir.mockRejectedValueOnce('拒絕存取');
        fireEvent.click(button);
        await waitFor(() => expect(toast).toHaveBeenCalledWith('無法顯示應用程式資料夾', '拒絕存取'));
    });

    it('reports a devtools command failure', async () => {
        const toast = vi.spyOn(toastService, 'error').mockReturnValue(1);
        setMockInvokeResult('open_devtools', new Error('denied'));
        render(<PAbout />);
        fireEvent.click(screen.getByRole('button', { name: '開啟' }));
        await waitFor(() => expect(toast).toHaveBeenCalledWith('無法開啟開發者工具', 'Error: denied'));
    });

    it('explains that resetting setup applies on the next launch', async () => {
        const ask = vi.spyOn(confirmService, 'ask').mockResolvedValue(true);
        const reset = vi.spyOn(setupService, 'resetStatus').mockResolvedValue(undefined);
        const toast = vi.spyOn(toastService, 'show');
        render(<PAbout />);
        fireEvent.click(screen.getByRole('button', { name: '重置' }));
        await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({
            message: '下次啟動時會開啟設定精靈',
        })));
        expect(ask).toHaveBeenCalledWith(expect.objectContaining({
            confirmLabel: '下次啟動時重新設定',
            message: expect.stringContaining('程式不會自動關閉'),
        }));
        expect(reset).toHaveBeenCalledOnce();
    });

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
