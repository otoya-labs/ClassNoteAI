/**
 * A microphone request that never answers must not leave the page on
 * 「準備錄音中…」 forever — but time spent in the permission dialog, or with the
 * window covered (WebKit holds the request then), is not a failure.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AudioRecorder, MIC_TIMEOUT_MESSAGE } from '../audioRecorder';

vi.mock('../toastService', () => ({ toastService: { warning: vi.fn() } }));

let answer!: (stream: MediaStream) => void;
let permission: PermissionState = 'granted';
const getUserMedia = vi.fn(() => new Promise<MediaStream>((resolve) => { answer = resolve; }));
let focused: ReturnType<typeof vi.spyOn>;
let visibility: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
    vi.useFakeTimers();
    permission = 'granted';
    focused = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
    Object.defineProperty(navigator, 'permissions', {
        configurable: true,
        value: { query: vi.fn(async () => ({ state: permission })) },
    });
});

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: undefined });
    Object.defineProperty(navigator, 'permissions', { configurable: true, value: undefined });
});

function open() {
    const outcome = { error: undefined as string | undefined, done: false };
    void new AudioRecorder().openStream().then(
        () => { outcome.done = true; },
        (error: Error) => { outcome.done = true; outcome.error = error.message; },
    );
    return outcome;
}

describe('microphone request timeout', () => {
    it('gives up with instructions after 20 s and closes a stream that arrives late', async () => {
        const outcome = open();
        await vi.advanceTimersByTimeAsync(19_000);
        expect(outcome.done).toBe(false);
        await vi.advanceTimersByTimeAsync(2_000);
        expect(outcome.error).toBe(MIC_TIMEOUT_MESSAGE);

        const stop = vi.fn();
        answer({ getTracks: () => [{ stop }] } as unknown as MediaStream);
        await vi.advanceTimersByTimeAsync(0);
        expect(stop).toHaveBeenCalled();
    });

    it('allows longer while the system has not asked the user yet', async () => {
        permission = 'prompt';
        const outcome = open();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(outcome.done).toBe(false);
        await vi.advanceTimersByTimeAsync(31_000);
        expect(outcome.error).toBe(MIC_TIMEOUT_MESSAGE);
    });

    it('does not count time while a dialog has focus or the window is covered', async () => {
        focused.mockReturnValue(false);
        const outcome = open();
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        focused.mockReturnValue(true);
        visibility.mockReturnValue('hidden');
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(outcome.done).toBe(false);
    });
});
