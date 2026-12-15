import { describe, it, expect, vi, afterEach } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { setMockInvokeResult } from '../../test/setup';
import { storageService } from '../../services/storageService';
import { render, screen, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('../../services/storageService', () => ({
    storageService: {
        getAppSettings: vi.fn(async () => ({})),
        saveAppSettings: vi.fn(async () => {}),
    },
}));

vi.mock('../../services/consentService', () => ({
    consentService: {
        getRecordingConsentState: vi.fn(() =>
            Promise.resolve({
                acknowledged: true,
                acknowledgedAt: undefined,
                version: 1,
            }),
        ),
        acknowledgeRecordingConsent: vi.fn(() => Promise.resolve()),
    },
    CONSENT_REMINDER_VERSION: 1,
}));

vi.mock('@tauri-apps/plugin-opener', () => ({
    openUrl: vi.fn(() => Promise.resolve()),
}));

// AIProviderSettings is mounted inside the wizard's ai-config step. It
// has its own service deps (LLMRegistry, keyStore). Stub it so wizard
// tests stay focused.
vi.mock('../AIProviderSettings', () => ({
    default: () => <div data-testid="stub-ai-provider-settings">AI Provider Settings stub</div>,
}));

import SetupWizard from '../SetupWizard';

afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
});

describe('SetupWizard — smoke', () => {
    it('mounts on the welcome step with the start button', () => {
        render(<SetupWizard onComplete={vi.fn()} />);
        expect(screen.getByText('歡迎使用 ClassNoteAI')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: /開始設置/ })).toBeInTheDocument();
    });

    it('clicking 開始設置 advances to the language step', async () => {
        const user = userEvent.setup();
        render(<SetupWizard onComplete={vi.fn()} />);
        await user.click(screen.getByRole('button', { name: /開始設置/ }));
        // Language step shows source/target language selection — assert
        // by the visible label/heading on that step. The exact heading
        // copy lives in renderLanguage; we just confirm we're no longer
        // on the welcome step.
        expect(screen.queryByText('歡迎使用 ClassNoteAI')).not.toBeInTheDocument();
    });

    it('welcome step shows the three feature cards', () => {
        render(<SetupWizard onComplete={vi.fn()} />);
        expect(screen.getByText('語音轉錄')).toBeInTheDocument();
        expect(screen.getByText('自動翻譯')).toBeInTheDocument();
        expect(screen.getByText('智能摘要')).toBeInTheDocument();
    });

    it('welcome step warns about model download requiring network', () => {
        render(<SetupWizard onComplete={vi.fn()} />);
        expect(
            screen.getByText(/首次使用需要下載必要的 AI 模型/),
        ).toBeInTheDocument();
    });

    it('renders the start button and the network-warning together (regression — both must be visible)', () => {
        // Combined check: an earlier bug had the welcome layout overflow
        // its container, clipping the start button below the fold (the
        // user couldn't actually proceed). We can't easily measure
        // overflow in jsdom, but we can assert both elements ARE in the
        // DOM and both belong to the same setup-step root.
        render(<SetupWizard onComplete={vi.fn()} />);
        const button = screen.getByRole('button', { name: /開始設置/ });
        const note = screen.getByText(/首次使用需要下載必要的 AI 模型/);
        // Climb to the nearest .setup-step ancestor for each.
        const buttonStep = button.closest('.setup-step');
        const noteStep = note.closest('.setup-step');
        expect(buttonStep).toBeTruthy();
        expect(noteStep).toBeTruthy();
        expect(buttonStep).toBe(noteStep);
    });
});

describe('SetupWizard — first recording', () => {
    async function openHardwareInfo() {
        const user = userEvent.setup();
        setMockInvokeResult('check_setup_status', {
            is_complete: false,
            total_download_size_mb: 851,
            requirements: [
                { id: 'nemotron_model', name: 'Nemotron INT8', category: 'Model', status: 'NotInstalled', install_size_mb: 851, is_optional: false },
                { id: 'embedding_model', name: 'BGE', category: 'Model', status: 'NotInstalled', install_size_mb: 128, is_optional: true },
            ],
        });
        render(<SetupWizard onComplete={vi.fn()} />);
        await user.click(screen.getByRole('button', { name: /開始設置/ }));
        expect(screen.getByText(/即時轉錄目前只支援英語/)).toBeInTheDocument();
        expect(screen.getByText(/若選擇 Google，字幕文字會傳給 Google/)).toBeInTheDocument();
        expect(screen.getAllByRole('combobox')).toHaveLength(1);
        await user.click(screen.getByRole('button', { name: /繼續/ }));
        await user.click(await screen.findByRole('button', { name: /跳過此步驟/ }));
        await screen.findByText('本機轉錄與硬體資訊');
        return user;
    }

    async function openInstallation() {
        const user = await openHardwareInfo();
        await user.click(await screen.findByRole('button', { name: /繼續/ }));
        await screen.findByText('Nemotron INT8');
        return user;
    }

    it('Windows displays relevant drivers only and never overwrites ASR preferences', async () => {
        vi.stubGlobal('navigator', { ...navigator, platform: 'Win32' });
        setMockInvokeResult('detect_gpu_backends', {
            cuda: { gpu_name: 'Test NVIDIA', driver_version: '600.00' },
            vulkan: true, metal: true,
        });
        const user = await openHardwareInfo();
        expect(screen.getByText(/即時英語轉錄使用 CPU/)).toBeInTheDocument();
        expect(screen.getByText('Test NVIDIA')).toBeInTheDocument();
        expect(screen.getByText('Vulkan')).toBeInTheDocument();
        expect(screen.queryByText(/Metal|macOS/)).toBeNull();
        await user.click(screen.getByRole('button', { name: /繼續/ }));
        await screen.findByText('Nemotron INT8');
        expect(storageService.saveAppSettings).toHaveBeenCalledTimes(1);
    });

    it('macOS lists Metal without Windows or NVIDIA driver instructions', async () => {
        vi.stubGlobal('navigator', { ...navigator, platform: 'MacIntel' });
        setMockInvokeResult('detect_gpu_backends', {
            cuda: { gpu_name: 'Test NVIDIA', driver_version: '600.00' },
            vulkan: true, metal: true,
        });
        await openHardwareInfo();
        expect(screen.getByText('Metal')).toBeInTheDocument();
        expect(screen.queryByText(/Windows|NVIDIA|Vulkan/)).toBeNull();
    });

    it('an unavailable optional GPU probe cannot block model installation', async () => {
        vi.stubGlobal('navigator', { ...navigator, platform: 'Win32' });
        setMockInvokeResult('detect_gpu_backends', new Error('probe unavailable'));
        await openInstallation();
        expect(screen.getByRole('button', { name: /開始安裝/ })).toBeEnabled();
    });

    it('defaults to the live English model without optional downloads', async () => {
        const user = await openInstallation();
        expect(storageService.saveAppSettings).toHaveBeenCalledWith(expect.objectContaining({
            translation: { source_language: 'en', target_language: 'zh-TW' },
        }));
        await user.click(screen.getByRole('button', { name: /開始安裝/ }));
        expect(invoke).toHaveBeenCalledWith('start_setup_installation', { requirementIds: ['nemotron_model'] });
        expect(await screen.findByText('設置完成！')).toBeInTheDocument();
        expect(invoke).toHaveBeenCalledWith('mark_setup_complete');
        expect(screen.queryByText(/翻譯功能已就緒/)).not.toBeInTheDocument();
    });

    it('does not mark setup complete when cancellation races a successful download', async () => {
        const user = await openInstallation();
        let finish!: () => void;
        setMockInvokeResult('start_setup_installation', new Promise<void>(resolve => {
            finish = resolve;
        }));
        await user.click(screen.getByRole('button', { name: /開始安裝/ }));
        await user.click(await screen.findByRole('button', { name: /取消安裝/ }));
        expect(invoke).toHaveBeenCalledWith('cancel_setup_installation');
        expect(screen.queryByRole('button', { name: /開始安裝/ })).not.toBeInTheDocument();
        finish();
        expect(await screen.findByRole('button', { name: /開始安裝/ })).toBeEnabled();
        expect(invoke).not.toHaveBeenCalledWith('mark_setup_complete');
    });

    it('offers a retry instead of completing when model installation fails', async () => {
        const user = await openInstallation();
        setMockInvokeResult('start_setup_installation', new Error('incomplete download'));
        await user.click(screen.getByRole('button', { name: /開始安裝/ }));
        expect(await screen.findByText(/incomplete download/)).toBeInTheDocument();
        expect(invoke).not.toHaveBeenCalledWith('mark_setup_complete');
        expect(screen.getByRole('button', { name: /開始安裝/ })).toBeEnabled();
    });
});
