import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authService } from '../../../services/authService';
import { UpdateProvider, rememberUpdatePreference } from '../UpdatePrompt';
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
    vi.stubEnv('DEV', false);
    lock.current = false;
    readSettings.mockResolvedValue(null);
    recording.getState.mockReturnValue({ status: 'idle' });
    recording.subscribe.mockImplementation((fn) => { notify = fn; return () => {}; });
    check.mockResolvedValue(release);
});

afterEach(() => {
    cleanup();
    authService.logout();
    localStorage.removeItem('classnote.updates.signedOut');
    vi.unstubAllEnvs();
    vi.useRealTimers();
    vi.resetAllMocks();
    Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
    Reflect.deleteProperty(HTMLDialogElement.prototype, 'close');
});

async function advance(ms: number) {
    await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
        await vi.dynamicImportSettled();
    });
}

async function startWithTimer(beforeCheck?: () => void) {
    vi.useFakeTimers();
    render(<UpdateProvider installing={lock}><div /></UpdateProvider>);
    beforeCheck?.();
    await advance(3000);
}

async function startup() {
    await startWithTimer();
    vi.useRealTimers();
}

async function manualCheck() {
    render(<UpdateProvider installing={lock}><PAbout /></UpdateProvider>);
    fireEvent.click(screen.getByRole('button', { name: '檢查更新' }));
    return screen.findByRole('button', { name: '下載並安裝' });
}

describe('ClassNoteAI updater', () => {
    it('automatically installs once after a full ten-second countdown, even before login', async () => {
        await startWithTimer();
        expect(screen.getByRole('dialog')).toHaveTextContent('10 秒後自動下載並安裝');
        fireEvent.mouseMove(window);
        await advance(9999);
        expect(install).not.toHaveBeenCalled();
        await advance(1);
        expect(install).toHaveBeenCalledWith(expect.any(Function), release);
        expect(lock.current).toBe(true);
        await advance(20000);
        expect(install).toHaveBeenCalledOnce();
    });

    it('does not schedule an update in a development build', async () => {
        vi.stubEnv('DEV', true);
        await startWithTimer();
        await advance(10000);
        expect(check).not.toHaveBeenCalled();
        expect(install).not.toHaveBeenCalled();
    });

    it.each([{ autoDownload: false }, { autoInstall: false }])('respects existing opt-out %j', async updates => {
        readSettings.mockResolvedValue({ updates });
        await startWithTimer();
        expect(screen.getByText('下載並安裝')).toBeEnabled();
        await advance(20000);
        expect(install).not.toHaveBeenCalled();
    });

    it('remembers a signed-in opt-out after logout without sharing the channel', async () => {
        rememberUpdatePreference({ autoDownload: false, channel: 'alpha' });
        await startWithTimer();
        expect(screen.getByText('下載並安裝')).toBeEnabled();
        await advance(10000);
        expect(install).not.toHaveBeenCalled();
    });

    it('makes a signed-out launch respect a previous opt-out of startup checks', async () => {
        rememberUpdatePreference({ autoCheck: false });
        await startWithTimer();
        expect(check).not.toHaveBeenCalled();
    });

    it('only prompts if someone interacted during startup', async () => {
        await startWithTimer(() => fireEvent.keyDown(window, { key: 'Tab' }));
        expect(screen.getByText('下載並安裝')).toBeEnabled();
        await advance(10000);
        expect(install).not.toHaveBeenCalled();
    });

    it.each(['pointerdown', 'wheel', 'touchstart', 'input', 'keydown'])('cancels the countdown on %s', async type => {
        await startWithTimer();
        fireEvent(window, new Event(type));
        expect(screen.getByText('下載並安裝')).toBeEnabled();
        await advance(10000);
        expect(install).not.toHaveBeenCalled();
    });

    it('respects deferral through the original deadline', async () => {
        await startWithTimer();
        fireEvent.click(screen.getByText('稍後再說'));
        await advance(20000);
        expect(install).not.toHaveBeenCalled();
    });

    it('supports installing immediately and never retries a failed installer', async () => {
        install.mockRejectedValueOnce(new Error('驗簽失敗'));
        await startWithTimer();
        fireEvent.click(screen.getByText('立即安裝'));
        await advance(20);
        expect(install).toHaveBeenCalledOnce();
        expect(screen.getByRole('alert')).toHaveTextContent('驗簽失敗');
        await advance(30000);
        expect(install).toHaveBeenCalledOnce();
    });

    it('does not retry a failed unattended install', async () => {
        install.mockRejectedValueOnce(new Error('驗簽失敗'));
        await startWithTimer();
        await advance(10000);
        expect(screen.getByRole('alert')).toHaveTextContent('驗簽失敗');
        await advance(30000);
        expect(install).toHaveBeenCalledOnce();
    });

    it('never rearms after recording changes from active to idle', async () => {
        await startWithTimer();
        act(() => notify({ status: 'recording' }));
        act(() => notify({ status: 'stopped', stopPhase: 'done' }));
        act(() => notify({ status: 'idle' }));
        expect(screen.getByText('下載並安裝')).toBeEnabled();
        await advance(10000);
        expect(install).not.toHaveBeenCalled();
    });

    it('never auto-installs after a previously stopped session', async () => {
        recording.getState.mockReturnValue({ status: 'stopped', stopPhase: 'done' });
        await startWithTimer();
        await advance(10000);
        expect(install).not.toHaveBeenCalled();
        expect(screen.getByText('下載並安裝')).toBeEnabled();
    });

    it('cancels an automatic install when the account changes', async () => {
        await startWithTimer();
        await act(async () => { await authService.setCurrentUser('test-switch-account'); });
        await advance(10000);
        expect(install).not.toHaveBeenCalled();
        expect(screen.getByText('下載並安裝')).toBeEnabled();
    });

    it('rechecks preferences and recording state at the deadline', async () => {
        await startWithTimer();
        readSettings.mockResolvedValue({ updates: { autoCheck: false } });
        await advance(10000);
        expect(install).not.toHaveBeenCalled();
    });

    it('retains manual control when the active recording changes before the last check', async () => {
        await startWithTimer();
        recording.getState.mockReturnValue({ status: 'stopped', stopPhase: 'done' });
        await advance(10000);
        expect(install).not.toHaveBeenCalled();
    });

    it('can disable auto-install while continuing to check', () => {
        render(<PAbout />);
        fireEvent.click(screen.getByRole('button', { name: '啟動時自動安裝' }));
        expect(save).toHaveBeenCalledWith({ updates: { channel: 'stable', autoInstall: false, autoDownload: false } });
    });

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

    it.each([
        ['The signature verification failed', '驗簽失敗，已停止安裝'],
        [new Error('error sending request for url (https://example.invalid/)'), '請檢查網路連線'],
        ['可用版本已變更，請重新檢查並確認更新。', '可用版本已變更'],
    ])('explains native updater failure %s without a misleading restart notice', async (reason, explanation) => {
        install.mockRejectedValueOnce(reason);
        fireEvent.click(await manualCheck());
        const alert = await screen.findByRole('alert');
        expect(alert).toHaveTextContent(explanation);
        expect(alert).not.toHaveTextContent(/signature verification|example.invalid/);
        expect(screen.queryByText(/安裝後程式會重新啟動/)).toBeNull();
        expect(screen.getByText('稍後再說')).toBeEnabled();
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
