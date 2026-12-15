/**
 * PTranslate · Phase 7 Sprint 3 R1 (S3g) tests.
 *
 * Coverage:
 *   1. mount → invoke get_gemma_status returns model_present=true
 *      → "✓ 已下載" rendered, no download button
 *   2. mount → model_present=false → 「✗ 模型尚未下載」 rendered + 下載 button
 *   3. click 下載 → invoke('download_gemma_model') called
 *   4. while downloading → button disabled + label「下載中…」
 *   5. progress event payload → taskTracker.update called with progress 0-1
 *   6. download success → taskTracker.complete + toast.success + status refresh
 *   7. download fail → taskTracker.fail + toast.error
 *   8. concurrent click 第二次 → no-op (only one invoke)
 *
 * The test mounts only the named-export `PTranslate` component to avoid
 * pulling the rest of ProfilePanes / ProfilePage shell.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import * as core from '@tauri-apps/api/core';
import * as tauriEvent from '@tauri-apps/api/event';

// ─── service mocks (must be set up before component import) ──────────

// useAppSettings — return stable settings so PTranslate doesn't await
// storageService.
const updateSettings = vi.hoisted(() => vi.fn());
vi.mock('../useAppSettings', () => ({
    useAppSettings: () => ({
        settings: {
            translation: {
                provider: 'gemma',
                source_language: 'auto',
                target_language: 'zh-TW',
                gemma_endpoint: 'http://127.0.0.1:8080',
                google_api_key: '',
            },
            subtitle: {
                font_size: 16,
                font_color: '#fff',
                background_opacity: 0.6,
                position: 'bottom',
                display_mode: 'en',
            },
        },
        loading: false,
        update: updateSettings,
        reload: vi.fn(),
    }),
}));

// taskTrackerService + toastService spies. We use vi.hoisted so the
// factories below (which run before module-level code thanks to
// vi.mock hoisting) can capture the same references that the test
// bodies assert against.
const { mockTaskTracker, mockToast } = vi.hoisted(() => ({
    mockTaskTracker: {
        start: vi.fn(
            (_input: { kind: string; label: string; lectureId?: string }) =>
                'tracker-mock-1',
        ),
        update: vi.fn(
            (_taskId: string, _patch: Record<string, unknown>) => undefined,
        ),
        complete: vi.fn((_taskId: string) => undefined),
        fail: vi.fn((_taskId: string, _err: string) => undefined),
        cancel: vi.fn((_taskId: string) => undefined),
        getActive: vi.fn(() => [] as unknown[]),
        getById: vi.fn(),
        subscribe: vi.fn(() => () => {}),
        reset: vi.fn(),
        cancelAll: vi.fn(),
    },
    mockToast: {
        success: vi.fn(),
        error: vi.fn(),
        info: vi.fn(),
        warning: vi.fn(),
        show: vi.fn(),
        dismiss: vi.fn(),
        subscribe: vi.fn(() => () => {}),
        clear: vi.fn(),
        pauseAll: vi.fn(),
        resumeAll: vi.fn(),
    },
}));

vi.mock('../../../services/taskTrackerService', () => ({
    taskTrackerService: mockTaskTracker,
}));

vi.mock('../../../services/toastService', () => ({
    toastService: mockToast,
}));

// ─── imports (after mocks) ────────────────────────────────────────────
import { PTranslate } from '../ProfilePanes';
import { gemmaLaunchArgs, managedGemmaPort } from '../../../services/gemmaSidecar';

interface GemmaSidecarStatus {
    binary_path: string | null;
    model_path: string;
    model_present: boolean;
    model_size_bytes: number;
    model_url: string;
    sidecar_running: boolean;
}

const STATUS_MISSING: GemmaSidecarStatus = {
    binary_path: null,
    model_path: '/tmp/gemma.gguf',
    model_present: false,
    model_size_bytes: 2_500_000_000,
    model_url: 'https://example.com/gemma.gguf',
    sidecar_running: false,
};

const STATUS_PRESENT: GemmaSidecarStatus = {
    ...STATUS_MISSING,
    model_present: true,
};

/**
 * Configurable invoke mock — each test seeds the responses it needs.
 * Default: get_gemma_status → STATUS_MISSING, download_gemma_model
 * resolves immediately, others → null.
 */
function setupInvoke(opts: {
    status?: GemmaSidecarStatus | (() => GemmaSidecarStatus);
    statusError?: unknown;
    download?: () => Promise<string>;
    startResult?: string;
    ct2?: boolean;
} = {}) {
    const statusFn = typeof opts.status === 'function'
        ? opts.status
        : () => opts.status ?? STATUS_MISSING;
    const downloadFn = opts.download ?? (async () => '/tmp/gemma.gguf');

    return vi.spyOn(core, 'invoke').mockImplementation(
        async (cmd: string, _args?: unknown) => {
            if (cmd === 'get_gemma_status') {
                if (opts.statusError) throw opts.statusError;
                return statusFn() as unknown as never;
            }
            if (cmd === 'get_build_features') return { nmt_local: opts.ct2 ?? false } as never;
            if (cmd === 'start_gemma_sidecar') return (opts.startResult ?? 'spawned') as never;
            if (cmd === 'download_gemma_model') {
                return (await downloadFn()) as unknown as never;
            }
            // Sidecar / health / etc. just resolve null so the polling
            // refreshes don't blow up.
            return null as unknown as never;
        },
    );
}

/**
 * Capture the listen callback so tests can fire a synthetic progress
 * event whenever they want.
 */
function setupListen() {
    type ProgressPayload = {
        downloaded: number;
        total: number;
        percent: number;
        speed_mbps: number;
        eta_seconds: number | null;
    };
    let captured: ((e: { payload: ProgressPayload }) => void) | null = null;
    const unlistenSpy = vi.fn();
    const listenSpy = vi.spyOn(tauriEvent, 'listen').mockImplementation(
        async (eventName: string, handler: unknown) => {
            if (eventName === 'gemma-download-progress') {
                captured = handler as (e: { payload: ProgressPayload }) => void;
            }
            return unlistenSpy as unknown as () => void;
        },
    );
    return {
        listenSpy,
        unlistenSpy,
        emit: (payload: ProgressPayload) => {
            captured?.({ payload });
        },
    };
}

beforeEach(() => {
    vi.clearAllMocks();
});

afterEach(() => {
    vi.restoreAllMocks();
});

// Drain the few promise ticks PTranslate's mount effect needs to land
// (dynamic-import + invoke + setState).
async function flush(times = 4) {
    for (let i = 0; i < times; i++) {
        // eslint-disable-next-line @typescript-eslint/no-empty-function
        await act(async () => {});
    }
}

describe('TranslateGemma launch and model selection', () => {
    const files = (['4b', '12b', '27b'] as const).map(variant => ({
        variant, label: variant.toUpperCase(), filename: `translategemma-${variant}.gguf`,
        expected_size: 2_489_909_312, present: false, url: 'https://example.com/legacy-link',
    }));
    const status = { ...STATUS_MISSING, binary_path: 'llama-server.exe', variants: files };

    it('offers a real download for the missing default 4B, even with legacy unavailable variant URLs', async () => {
        const spy = setupInvoke({ status });
        setupListen();
        render(<PTranslate />);
        await flush();
        expect(screen.queryByText('translategemma-12b')).toBeNull();
        expect(screen.queryByText('translategemma-27b')).toBeNull();
        expect(screen.queryByText('使用中')).toBeNull();
        expect(screen.getByRole('button', { name: '啟動' })).toBeDisabled();
        await act(async () => fireEvent.click(screen.getByRole('button', { name: '下載' })));
        expect(spy).toHaveBeenCalledWith('download_gemma_model', { variant: '4b' });
    });

    it('uses an installed larger file and the explicitly saved local port, showing conflicts', async () => {
        const spy = setupInvoke({
            status: () => ({ ...status, variants: [files[0], { ...files[1], present: true, url: null }] }),
            startResult: 'port_in_use',
        });
        render(<PTranslate />);
        await flush();
        expect(screen.getByText('translategemma-12b')).toBeInTheDocument();
        expect(screen.getByText('已選擇')).toBeInTheDocument();
        await act(async () => fireEvent.click(screen.getByRole('button', { name: '啟動' })));
        expect(spy).toHaveBeenCalledWith('start_gemma_sidecar', { modelPath: '/tmp/translategemma-12b.gguf', port: 8080 });
        expect(screen.getByText(/連接埠已被其他程式使用/)).toBeInTheDocument();
        expect(mockToast.success).not.toHaveBeenCalled();
    });

    it('selects the saved local GGUF and never starts a missing binary', () => {
        const installed = { ...status, model_path: 'C:\\models\\default.gguf', variants: files.map(file => ({ ...file, present: true })) };
        expect(gemmaLaunchArgs(installed, { gemma_variant: '27b' })).toEqual({
            modelPath: 'C:\\models\\translategemma-27b.gguf', port: 17887,
        });
        expect(gemmaLaunchArgs(installed, { gemma_endpoint: 'http://localhost:62464/' })).toEqual({
            modelPath: 'C:\\models\\translategemma-4b.gguf', port: 62464,
        });
        expect(gemmaLaunchArgs({ ...installed, binary_path: null })).toBeNull();
        expect(gemmaLaunchArgs(status)).toBeNull();
    });

    it.each(['http://myhost:8080', 'https://localhost:9000', 'http://127.0.0.1:0',
        'http://localhost:65536', 'http://localhost:1234/v1'])('does not launch a local service for %s', endpoint => {
        expect(managedGemmaPort(endpoint)).toBeNull();
    });
});

describe('PTranslate · S3g model download', () => {
    it.each([false, true])('only offers CT2 in a supporting build (nmt_local=%s)', async ct2 => {
        setupInvoke({ ct2 });
        render(<PTranslate />);
        await flush();
        expect(!!screen.queryByRole('button', { name: '本地 CT2' })).toBe(ct2);
        if (!ct2) expect(screen.getByText(/此版本未包含 CT2/)).toBeInTheDocument();
    });

    it('persists a single-language display mode independently of translation consent', async () => {
        setupInvoke();
        render(<PTranslate />);
        await flush();
        fireEvent.click(screen.getByRole('button', { name: '譯文' }));
        expect(updateSettings).toHaveBeenCalledWith({
            subtitle: expect.objectContaining({ display_mode: 'zh', font_size: 16 }),
        });
    });

    it('offers a translation opt-out without changing the chosen provider', async () => {
        setupInvoke();
        render(<PTranslate />);
        await flush();
        expect(screen.getByText(/字幕文字會傳送至 Google/)).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: '自動翻譯字幕' }));
        expect(updateSettings).toHaveBeenCalledWith({
            translation: expect.objectContaining({ enabled: false, provider: 'gemma' }),
        });
    });

    // cp75.10: legacy STATUS_* doesn't carry per-variant info → exercises
    // the legacy single-card fallback path. The card surfaces "下載" /
    // "切換" / "使用中" labels via ModelCard rather than the old
    // 「✓ 已下載 / ✗ 模型尚未下載」 prose row.
    it('1. mount → model_present=true → no 下載 button (loaded card shows 切換)', async () => {
        setupInvoke({ status: STATUS_PRESENT });
        setupListen();

        render(<PTranslate />);
        await flush();

        // The fallback card name should be visible.
        expect(screen.getByText(/translategemma-4b/)).toBeInTheDocument();
        // Loaded + active sidecar → button label is 「使用中」 (legacy
        // fallback treats sidecar_running as active). model_present=true
        // + sidecar_running=false → button is 「切換」. Either way no
        // "下載" download button.
        expect(screen.queryByRole('button', { name: '下載' })).toBeNull();
        expect(screen.queryByRole('button', { name: '下載中…' })).toBeNull();
    });

    it('2. mount → model_present=false → 下載 button rendered', async () => {
        setupInvoke({ status: STATUS_MISSING });
        setupListen();

        render(<PTranslate />);
        await flush();

        const btn = screen.getByRole('button', { name: '下載' });
        expect(btn).toBeInTheDocument();
        expect(btn).not.toBeDisabled();
    });

    it('3. click 下載 → invoke download_gemma_model({variant:"4b"}) + taskTracker.start', async () => {
        const invokeSpy = setupInvoke({
            status: STATUS_MISSING,
            download: async () => '/tmp/gemma.gguf',
        });
        setupListen();

        render(<PTranslate />);
        await flush();

        const btn = screen.getByRole('button', { name: '下載' });
        await act(async () => {
            fireEvent.click(btn);
        });

        // cp75.10: now passes variant param
        expect(invokeSpy).toHaveBeenCalledWith('download_gemma_model', {
            variant: '4b',
        });
        expect(mockTaskTracker.start).toHaveBeenCalledTimes(1);
        const startArg = mockTaskTracker.start.mock.calls[0][0];
        expect(startArg.kind).toBe('export');
        expect(typeof startArg.label).toBe('string');
    });

    it('4. while downloading → button disabled + label 下載中…', async () => {
        // Make download_gemma_model hang so the UI stays in the
        // "downloading" branch until we choose to release it.
        let releaseDownload: ((v: string) => void) | undefined;
        const downloadPromise = new Promise<string>((res) => {
            releaseDownload = res;
        });
        setupInvoke({
            status: STATUS_MISSING,
            download: () => downloadPromise,
        });
        setupListen();

        render(<PTranslate />);
        await flush();

        await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: '下載' }));
        });

        const btn = screen.getByRole('button', { name: '下載中…' });
        expect(btn).toBeDisabled();

        // Cleanup: release the hung promise so afterEach doesn't hang.
        await act(async () => {
            releaseDownload?.('/tmp/gemma.gguf');
        });
    });

    it('5. progress event → taskTracker.update called with normalized 0-1 progress', async () => {
        let releaseDownload: ((v: string) => void) | undefined;
        const downloadPromise = new Promise<string>((res) => {
            releaseDownload = res;
        });
        setupInvoke({
            status: STATUS_MISSING,
            download: () => downloadPromise,
        });
        const { emit } = setupListen();

        render(<PTranslate />);
        await flush();

        await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: '下載' }));
        });

        // PTranslate calls listen(...) inside handleDownload (lazy);
        // we need to flush the listen await before firing.
        await flush();

        await act(async () => {
            emit({
                downloaded: 500_000_000,
                total: 2_500_000_000,
                percent: 20,
                speed_mbps: 12.3,
                eta_seconds: 30,
            });
        });

        expect(mockTaskTracker.update).toHaveBeenCalled();
        const calls = mockTaskTracker.update.mock.calls;
        const lastCall = calls[calls.length - 1];
        const [taskId, patch] = lastCall;
        expect(taskId).toBe('tracker-mock-1');
        // 20% → 0.2 (clamped to [0,1])
        expect(patch.progress).toBeCloseTo(0.2, 5);
        expect(patch.status).toBe('running');

        await act(async () => {
            releaseDownload?.('/tmp/gemma.gguf');
        });
    });

    it('6. download success → taskTracker.complete + toast.success + 重抓 status', async () => {
        let presentCalls = 0;
        setupInvoke({
            status: () => {
                presentCalls++;
                // First call (mount) returns missing, post-download
                // call returns present.
                return presentCalls === 1 ? STATUS_MISSING : STATUS_PRESENT;
            },
            download: async () => '/tmp/gemma.gguf',
        });
        setupListen();

        render(<PTranslate />);
        await flush();

        await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: '下載' }));
        });
        await flush(6);

        expect(mockTaskTracker.complete).toHaveBeenCalledWith('tracker-mock-1');
        expect(mockTaskTracker.fail).not.toHaveBeenCalled();
        expect(mockToast.success).toHaveBeenCalled();

        // Refreshed status: loaded card no longer shows the 下載 button.
        await waitFor(() => {
            expect(
                screen.queryByRole('button', { name: '下載' }),
            ).toBeNull();
        });
    });

    it('7. download fail → taskTracker.fail + toast.error', async () => {
        setupInvoke({
            status: STATUS_MISSING,
            download: async () => {
                throw new Error('network down');
            },
        });
        setupListen();

        render(<PTranslate />);
        await flush();

        await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: '下載' }));
        });
        await flush(6);

        expect(mockTaskTracker.fail).toHaveBeenCalled();
        const failCall = mockTaskTracker.fail.mock.calls[0];
        expect(failCall[0]).toBe('tracker-mock-1');
        expect(String(failCall[1])).toMatch(/network down/);
        expect(mockToast.error).toHaveBeenCalled();
        expect(mockTaskTracker.complete).not.toHaveBeenCalled();
    });

    it('8. concurrent click → 第二次 click no-op (only one invoke + one task start)', async () => {
        let releaseDownload: ((v: string) => void) | undefined;
        const downloadPromise = new Promise<string>((res) => {
            releaseDownload = res;
        });
        const invokeSpy = setupInvoke({
            status: STATUS_MISSING,
            download: () => downloadPromise,
        });
        setupListen();

        render(<PTranslate />);
        await flush();

        const btn = screen.getByRole('button', { name: '下載' });
        await act(async () => {
            fireEvent.click(btn);
        });
        // Now the button label flipped to 下載中… and is disabled.
        const busyBtn = screen.getByRole('button', { name: '下載中…' });
        await act(async () => {
            fireEvent.click(busyBtn);
        });

        const downloadInvocations = invokeSpy.mock.calls.filter(
            (c) => c[0] === 'download_gemma_model',
        );
        expect(downloadInvocations.length).toBe(1);
        expect(mockTaskTracker.start).toHaveBeenCalledTimes(1);

        await act(async () => {
            releaseDownload?.('/tmp/gemma.gguf');
        });
    });
});
