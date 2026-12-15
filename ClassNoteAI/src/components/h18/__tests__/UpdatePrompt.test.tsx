import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UpdateProvider } from '../UpdatePrompt';
import { PAbout } from '../ProfilePanes';
import type { RecordingSessionState } from '../../../services/recordingSessionService';

const { check, install, readSettings, recording, save } = vi.hoisted(() => ({
    check: vi.fn(),
    install: vi.fn(),
    readSettings: vi.fn(),
    recording: { getState: vi.fn(), subscribe: vi.fn() },
    save: vi.fn(),
}));

vi.mock('../../../services/recordingSessionService', () => ({ recordingSessionService: recording }));
vi.mock('../../../services/storageService', () => ({ storageService: { getAppSettings: readSettings } }));
vi.mock('../../../services/updateService', () => ({ updateService: { checkForUpdates: check, downloadAndInstall: install } }));
vi.mock('../useAppSettings', () => ({
    useAppSettings: () => ({ settings: { updates: { channel: 'stable' } }, update: save }),
}));
vi.mock('@tauri-apps/api/app', () => ({ getVersion: async () => '0.7.1' }));

const release = { available: true, channel: 'stable', version: '0.8.0' };
const lock = { current: false };
let notify: (state: Partial<RecordingSessionState>) => void;

beforeEach(() => {
    // jsdom has a dialog element but lacks native top-layer and focus behaviour.
    HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    HTMLDialogElement.prototype.close = function () { this.open = false; };
    lock.current = false;
    readSettings.mockResolvedValue(null);
    recording.getState.mockReturnValue({ status: 'idle' });
    recording.subscribe.mockImplementation((fn) => { notify = fn; return () => {}; });
    check.mockResolvedValue(release);
});

afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.resetAllMocks();
    Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
    Reflect.deleteProperty(HTMLDialogElement.prototype, 'close');
});

async function startup() {
    vi.useFakeTimers();
    render(<UpdateProvider installing={lock}><div /></UpdateProvider>);
    await act(async () => { await vi.advanceTimersByTimeAsync(3001); });
    vi.useRealTimers();
}

async function manualCheck() {
    render(<UpdateProvider installing={lock}><PAbout /></UpdateProvider>);
    fireEvent.click(screen.getByRole('button', { name: '檢查更新' }));
    return screen.findByRole('button', { name: '下載並安裝' });
}

describe('ClassNoteAI updater', () => {
    it('offers startup updates by default and allows deferral without downloading', async () => {
        await startup();
        expect(await screen.findByRole('dialog')).toHaveTextContent('v0.8.0');
        fireEvent.click(screen.getByText('稍後再說'));
        expect(screen.queryByRole('dialog')).toBeNull();
        expect(install).not.toHaveBeenCalled();
    });

    it('respects the startup opt-out', async () => {
        readSettings.mockResolvedValue({ updates: { autoCheck: false } });
        await startup();
        expect(check).not.toHaveBeenCalled();
        expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('preserves the selected channel when opting out', () => {
        render(<PAbout />);
        fireEvent.click(screen.getByRole('button', { name: '啟動時檢查更新' }));
        expect(save).toHaveBeenCalledWith({ updates: { autoCheck: false, channel: 'stable' } });
    });

    it('waits until recording finishes before opening an automatic prompt', async () => {
        recording.getState.mockReturnValue({ status: 'paused' });
        await startup();
        await waitFor(() => expect(recording.subscribe).toHaveBeenCalled());
        expect(screen.queryByRole('dialog')).toBeNull();
        act(() => notify({ status: 'stopping' }));
        expect(screen.queryByRole('dialog')).toBeNull();
        act(() => notify({ status: 'stopped', stopPhase: 'done' }));
        expect(screen.getByRole('dialog')).toBeVisible();
    });

    it.each(['recording', 'paused', 'stopping', 'stopped'])('blocks manual installation while %s or unsaved', async (status) => {
        recording.getState.mockReturnValue({ status, stopPhase: status === 'stopped' ? 'failed' : undefined });
        const button = await manualCheck();
        expect(button).toBeDisabled();
        fireEvent.click(button);
        expect(install).not.toHaveBeenCalled();
    });

    it('rechecks recording state when confirming', async () => {
        const button = await manualCheck();
        recording.getState.mockReturnValue({ status: 'recording' });
        fireEvent.click(button);
        expect(button).toBeDisabled();
        expect(install).not.toHaveBeenCalled();
    });

    it('passes the exact approved offer and stays locked through native restart', async () => {
        install.mockImplementationOnce(async (progress) => progress({ total: 100, percentage: 62 }));
        const button = await manualCheck();
        expect(install).not.toHaveBeenCalled();
        fireEvent.click(button);
        expect(await screen.findByRole('progressbar')).toBeInTheDocument();
        await waitFor(() => expect(install).toHaveBeenCalledWith(expect.any(Function), release));
        expect(screen.getByRole('progressbar')).toHaveAttribute('value', '62');
        expect(lock.current).toBe(true);
        fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }));
        expect(screen.getByRole('dialog')).toBeVisible();
        expect(screen.queryByText('稍後再說')).toBeNull();
    });

    it('unlocks on failure and retains the manual fallback', async () => {
        install.mockRejectedValueOnce(new Error('驗簽失敗'));
        fireEvent.click(await manualCheck());
        expect(await screen.findByRole('alert')).toHaveTextContent('驗簽失敗');
        expect(lock.current).toBe(false);
        expect(screen.getByText('手動下載')).toBeEnabled();
        fireEvent.click(screen.getByText('稍後再說'));
        fireEvent.click(screen.getByRole('button', { name: '安裝更新' }));
        expect(screen.getByText('下載並安裝')).toBeEnabled();
    });
});
