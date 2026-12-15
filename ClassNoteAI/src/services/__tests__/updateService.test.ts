import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { updateService } from '../updateService';

const { invoke, listen, remove, prefs, recording } = vi.hoisted(() => ({
    invoke: vi.fn(), listen: vi.fn(), remove: vi.fn(), prefs: vi.fn(), recording: vi.fn(),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen }));
vi.mock('../storageService', () => ({ storageService: { getAppSettings: prefs } }));
vi.mock('../recordingSessionService', () => ({ recordingSessionService: { getState: recording } }));

const offer = { channel: 'stable' as const, available: true, version: '0.7.2' };
beforeEach(() => {
    vi.stubEnv('DEV', false);
    vi.resetAllMocks();
    prefs.mockResolvedValue({});
    recording.mockReturnValue({ status: 'idle' });
    listen.mockResolvedValue(remove);
});
afterEach(() => vi.unstubAllEnvs());

describe('signed desktop updates', () => {
    it.each(['stable', 'alpha', 'beta'])('checks %s and preserves its offer and native release notes', async channel => {
        prefs.mockResolvedValue({ updates: { channel } });
        invoke.mockResolvedValue({ available: true, version: '0.7.2', notes: 'Changes' });
        expect(await updateService.checkForUpdates()).toMatchObject({ ...offer, channel, body: 'Changes' });
        expect(invoke).toHaveBeenCalledWith('check_update_for_channel', { channel });
    });

    it('reports malformed update offers instead of claiming the installed version is current', async () => {
        invoke.mockResolvedValue({ available: true, version: null });
        await expect(updateService.checkForUpdates()).rejects.toThrow('不完整');
    });

    it('does not use another channel on install or run multiple installers', async () => {
        prefs.mockResolvedValueOnce({ updates: { channel: 'alpha' } });
        await expect(updateService.downloadAndInstall(undefined, offer)).rejects.toThrow('通道已變更');
        const task = updateService.downloadAndInstall(undefined, offer);
        await expect(updateService.downloadAndInstall(undefined, offer)).rejects.toThrow('正在安裝');
        await task;
        expect(invoke).toHaveBeenCalledTimes(1);
        expect(invoke).toHaveBeenCalledWith('download_and_install_update', {
            channel: 'stable', expectedVersion: '0.7.2',
        });
    });

    it.each(['recording', 'paused', 'stopping', 'stopped'])('blocks an unsafe restart in %s', async status => {
        recording.mockReturnValue({ status, stopPhase: status === 'stopped' ? 'failed' : undefined });
        await expect(updateService.downloadAndInstall(vi.fn(), offer)).rejects.toThrow('儲存錄音');
        expect(remove).toHaveBeenCalledOnce();
        expect(invoke).not.toHaveBeenCalled();
    });

    it('accumulates progress and releases the listener and lock after a failed signature', async () => {
        const progress = vi.fn();
        listen.mockImplementation(async (_, callback) => {
            for (const chunkLength of [2, 6]) callback({ payload: { chunkLength, contentLength: 8 } });
            return remove;
        });
        invoke.mockRejectedValueOnce(new Error('bad signature'));
        await expect(updateService.downloadAndInstall(progress, offer)).rejects.toThrow('bad signature');
        expect(progress.mock.calls.map(([p]) => p.percentage)).toEqual([25, 100]);
        expect(remove).toHaveBeenCalledOnce();
        await updateService.downloadAndInstall(undefined, offer);
        expect(invoke).toHaveBeenCalledTimes(2);
    });
});
