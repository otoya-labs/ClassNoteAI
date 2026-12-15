import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { audioDeviceService } from '../../../services/audioDeviceService';
import { PAudio } from '../ProfilePanes';

const update = vi.hoisted(() => vi.fn());
vi.mock('../useAppSettings', () => ({
    useAppSettings: () => ({
        settings: { audio: { sample_rate: 48000, chunk_duration: 5, auto_switch_detection: false } },
        update,
    }),
}));

const getUserMedia = vi.fn();
const enumerateDevices = vi.fn();

beforeEach(() => {
    audioDeviceService.destroy();
    vi.stubGlobal('navigator', { platform: 'Win32', mediaDevices: { getUserMedia, enumerateDevices } });
});

afterEach(() => {
    audioDeviceService.destroy();
    vi.unstubAllGlobals();
});

it('only requests permission on click and gives Windows-specific guidance for a refusal', async () => {
    getUserMedia.mockRejectedValueOnce(new DOMException('blocked', 'NotAllowedError'));
    render(<PAudio />);
    expect(getUserMedia).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '檢查麥克風權限' }));
    expect(await screen.findByText(/Windows 設定/)).toBeInTheDocument();
    expect(screen.queryByText(/macOS/)).toBeNull();
});

it('uses the selected ID for the next recording even with duplicate device names', async () => {
    const stop = vi.fn();
    getUserMedia.mockResolvedValueOnce({ getTracks: () => [{ stop }] });
    enumerateDevices.mockResolvedValue([
        { kind: 'audioinput', deviceId: 'default', label: 'Default' },
        { kind: 'audioinput', deviceId: 'first', label: 'USB microphone' },
        { kind: 'audioinput', deviceId: 'second', label: 'USB microphone' },
    ]);
    render(<PAudio />);
    fireEvent.click(screen.getByRole('button', { name: '檢查麥克風權限' }));
    expect(await screen.findAllByRole('option', { name: 'USB microphone' })).toHaveLength(2);
    expect(stop).toHaveBeenCalledOnce();
    fireEvent.change(screen.getByLabelText('輸入裝置'), { target: { value: 'second' } });
    await waitFor(() => expect(update).toHaveBeenCalledWith({
        audio: { device_id: 'second', sample_rate: 48000, chunk_duration: 5, auto_switch_detection: false },
    }));
    expect(audioDeviceService.getPreferredDeviceId()).toBe('second');
    expect(getUserMedia).toHaveBeenCalledOnce();
});
