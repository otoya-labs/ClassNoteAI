import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { storageService } from './storageService';
import { REPOSITORY_URL } from '../utils/projectLinks';

export type ReleaseChannel = 'stable' | 'beta' | 'alpha';

export interface UpdateInfo {
    available: boolean;
    channel?: ReleaseChannel;
    version?: string;
    body?: string;
    date?: string;
}

export interface UpdateProgress {
    downloaded: number;
    total: number;
    percentage: number;
}

class UpdateService {
    private installing = false;

    /**
     * Which release channel the user is subscribed to. Defaults to
     * `stable` on any read failure — we never want a storage hiccup to
     * silently shift the user onto prereleases.
     */
    async getReleaseChannel(): Promise<ReleaseChannel> {
        try {
            const settings = await storageService.getAppSettings();
            const channel = settings?.updates?.channel;
            if (channel === 'beta' || channel === 'alpha') return channel;
            return 'stable';
        } catch {
            return 'stable';
        }
    }

    async setReleaseChannel(channel: ReleaseChannel): Promise<void> {
        const settings = (await storageService.getAppSettings()) ?? ({} as any);
        const next = { ...settings, updates: { ...(settings.updates ?? {}), channel } };
        await storageService.saveAppSettings(next);
    }

    /**
     * Check for available updates on the currently selected channel.
     */
    async checkForUpdates(): Promise<UpdateInfo> {
        if (import.meta.env.DEV) {
            console.log('[UpdateService] Running in development mode, updates disabled.');
            return { available: false };
        }

        const channel = await this.getReleaseChannel();
        // The Rust plugin selects CPU, CUDA or Apple Silicon from the
        // installed build, including when the default channel is stable.
        const result = await invoke<{
            available: boolean;
            version?: string | null;
            notes?: string | null;
            date?: string | null;
        }>('check_update_for_channel', { channel });
        if (!result || typeof result.available !== 'boolean' || (result.available && !result.version)) {
            throw new Error('更新資訊不完整，請稍後再試。');
        }
        return {
            available: result.available,
            version: result.version ?? undefined,
            channel,
            body: result.notes ?? undefined,
            date: result.date ?? undefined,
        };
    }

    async downloadAndInstall(
        onProgress: ((progress: UpdateProgress) => void) | undefined,
        offer: UpdateInfo,
    ): Promise<void> {
        if (this.installing) throw new Error('正在安裝更新。');
        const { channel, version } = offer;
        if (!offer.available || !version || !channel) throw new Error('請先重新檢查更新。');
        this.installing = true;
        let unlisten: (() => void) | undefined;
        try {
            if (channel !== await this.getReleaseChannel()) {
                throw new Error('更新通道已變更，請重新檢查。');
            }
            let downloaded = 0;
            if (onProgress) {
                unlisten = await listen<{ chunkLength: number; contentLength: number | null }>(
                    'update-progress', ({ payload }) => {
                        downloaded += payload.chunkLength;
                        const total = payload.contentLength ?? 0;
                        onProgress({
                            downloaded, total,
                            percentage: total > 0 ? Math.min(100, Math.round(downloaded / total * 100)) : 0,
                        });
                    },
                );
            }
            const { recordingSessionService } = await import('./recordingSessionService');
            const { status, stopPhase } = recordingSessionService.getState();
            if (status !== 'idle' && (status !== 'stopped' || stopPhase === 'failed')) {
                throw new Error('請先結束並儲存錄音，再安裝更新。');
            }
            await invoke('download_and_install_update', { channel, expectedVersion: version });
        } finally {
            this.installing = false;
            unlisten?.();
        }
    }

    async openReleasePage(version: string): Promise<void> {
        const { openUrl } = await import('@tauri-apps/plugin-opener');
        await openUrl(REPOSITORY_URL + '/releases/tag/v' + encodeURIComponent(version));
    }
}

export const updateService = new UpdateService();
