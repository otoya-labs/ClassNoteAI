import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { describe, expect, it, vi } from 'vitest';
import { setMockInvokeResult } from '../../../test/setup';
import { PTranscribe } from '../ProfilePanes';

const { update, preferences } = vi.hoisted(() => ({
    update: vi.fn(),
    preferences: { parakeetVariant: 'int8', asrBackend: 'metal' },
}));

vi.mock('../useAppSettings', () => ({
    useAppSettings: () => ({ settings: { experimental: preferences }, update, loading: false }),
}));

function models(int8: boolean, fp32: boolean) {
    setMockInvokeResult('get_parakeet_status', {
        loaded_variant: null,
        variants: [
            { variant: 'int8', present: int8, total_size: 891769206, bytes_on_disk: int8 ? 891769206 : 0 },
            { variant: 'fp32', present: fp32, total_size: 2514757331, bytes_on_disk: fp32 ? 2514757331 : 0 },
        ],
    });
}

async function card(variant: string) {
    return within((await screen.findByText('Nemotron ' + variant)).parentElement!);
}

describe('local transcription settings', () => {
    it('does not label a missing default model as selected, and can download it', async () => {
        models(false, false);
        render(<PTranscribe />);
        const int8 = await card('INT8');
        expect(screen.queryByText('已選擇')).toBeNull();
        expect(screen.getByText(/本機 CPU/)).toBeInTheDocument();
        expect(screen.queryByText(/Metal|Vulkan|CUDA|後端偏好|Log 等級|Parakeet/)).toBeNull();
        expect(screen.queryByRole('combobox')).toBeNull();
        models(true, false);
        fireEvent.click(int8.getByRole('button', { name: '下載' }));
        await waitFor(() => expect(invoke).toHaveBeenCalledWith('parakeet_download_model', { variant: 'int8' }));
        expect(await int8.findByRole('button', { name: '已選擇' })).toBeDisabled();
    });

    it('selects the installed model when a stale preference points to a missing one', async () => {
        models(false, true);
        render(<PTranscribe />);
        expect((await card('FP32')).getByRole('button', { name: '已選擇' })).toBeDisabled();
        expect((await card('INT8')).getByRole('button', { name: '下載' })).toBeEnabled();
    });

    it('persists selection of another installed model without changing unrelated preferences', async () => {
        models(true, true);
        render(<PTranscribe />);
        fireEvent.click((await card('FP32')).getByRole('button', { name: '切換' }));
        expect(update).toHaveBeenCalledWith({ experimental: { ...preferences, parakeetVariant: 'fp32' } });
    });

    it('offers a retry instead of downloading on a failed model status check', async () => {
        setMockInvokeResult('get_parakeet_status', new Error('not ready'));
        render(<PTranscribe />);
        const retry = await screen.findByRole('button', { name: '重新檢查' });
        expect(screen.queryByText('下載')).toBeNull();
        models(true, false);
        fireEvent.click(retry);
        expect(await screen.findByText('Nemotron INT8')).toBeInTheDocument();
    });
});
