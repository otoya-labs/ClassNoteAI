/**
 * Setup Service
 * 
 * Frontend service for interacting with the Rust setup module.
 */

import { invoke } from '@tauri-apps/api/core';
import { listen, UnlistenFn } from '@tauri-apps/api/event';
import { SetupStatus, Progress, Requirement, isInstalled } from '../types/setup';
import { getPlatform } from '../utils/platform';

interface GpuDetection {
    cuda: { gpu_name: string; driver_version: string } | null;
    metal: boolean;
    vulkan: boolean;
}

export interface HardwareInfo {
    label: string;
    detail: string;
}

export const setupService = {
    /** The native probe reports drivers, not the active ASR execution provider. */
    async getHardwareInfo(): Promise<HardwareInfo[]> {
        const platform = getPlatform();
        if (platform === 'unknown') return [];
        const info = await invoke<GpuDetection>('detect_gpu_backends', { preference: 'auto' });
        if (platform === 'macos') {
            return info?.metal ? [{ label: 'Metal', detail: 'macOS 內建的圖形加速' }] : [];
        }
        const rows: HardwareInfo[] = [];
        if (info?.cuda) {
            rows.push({
                label: info.cuda.gpu_name,
                detail: `NVIDIA 驅動程式 ${info.cuda.driver_version}`,
            });
        }
        if (info?.vulkan) rows.push({ label: 'Vulkan', detail: '已安裝載入程式' });
        return rows;
    },

    /**
     * Check the current setup status
     */
    async checkStatus(): Promise<SetupStatus> {
        return invoke<SetupStatus>('check_setup_status');
    },

    /**
     * Check if setup is complete
     */
    async isComplete(): Promise<boolean> {
        return invoke<boolean>('is_setup_complete');
    },

    /**
     * Start installation of specified requirements
     */
    async startInstallation(requirementIds: string[]): Promise<void> {
        return invoke('start_setup_installation', { requirementIds });
    },

    /**
     * Cancel the current installation
     */
    async cancelInstallation(): Promise<void> {
        return invoke('cancel_setup_installation');
    },

    /**
     * Mark setup as complete
     */
    async markComplete(): Promise<void> {
        return invoke('mark_setup_complete');
    },

    /**
     * Reset setup status (for debugging)
     */
    async resetStatus(): Promise<void> {
        return invoke('reset_setup_status');
    },

    /**
     * Listen for progress updates
     */
    onProgress(callback: (progress: Progress) => void): Promise<UnlistenFn> {
        return listen<Progress>('setup-progress', (event) => {
            callback(event.payload);
        });
    },

    /**
     * Get list of missing requirements (not installed and not optional)
     */
    getMissingRequirements(status: SetupStatus): Requirement[] {
        return status.requirements.filter(
            r => !r.is_optional && !isInstalled(r.status)
        );
    },

    /**
     * Get list of optional missing requirements
     */
    getOptionalMissing(status: SetupStatus): Requirement[] {
        return status.requirements.filter(
            r => r.is_optional && !isInstalled(r.status)
        );
    },

    /**
     * Get list of all missing requirement IDs
     */
    getAllMissingIds(status: SetupStatus, optional: boolean | string[] = false): string[] {
        const wantsOptional = (id: string) =>
            Array.isArray(optional) ? optional.includes(id) : optional;
        return status.requirements
            .filter(r => {
                const isMissing = !isInstalled(r.status);
                // OS version and disk space are checks, never install targets.
                return r.category !== 'System' && isMissing && (!r.is_optional || wantsOptional(r.id));
            })
            .map(r => r.id);
    }
};

