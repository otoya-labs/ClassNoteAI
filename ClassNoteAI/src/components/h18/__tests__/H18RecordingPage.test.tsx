/**
 * H18RecordingPage tests · Phase 7 Sprint 1 (S1.4)
 *
 * 驗證 H18RecordingPage 是 singleton thin reader 的正確消費者：
 *   1. mount 時讀 singleton state (idle / recording 各種)
 *   2. unmount 時不呼叫 singleton.stop() — 切頁不停錄音
 *   3. stopPhase 變化時 transport bar 顯示對應 hint
 *   4. status='paused' 時顯示「PAUSED」徽章
 *   5. stopPhase='failed' 時顯示錯誤狀態
 *
 * AudioRecorder + transcriptionService + storageService 全 mock 掉，
 * 避免 mount 時跑真 AudioContext / Tauri invoke。subtitleService 用真，
 * 但 beforeEach .clear()。
 *
 * Reset 策略：beforeEach 顯式 `recordingSessionService.reset()` 跟 Sprint 0
 * S0.14 妥協方案一致（singleton 沒 auto-register reset）。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { open } from '@tauri-apps/plugin-dialog';
import { readFile, writeFile } from '@tauri-apps/plugin-fs';
vi.mock('@tauri-apps/api/path', () => ({
    appDataDir: async () => 'D:/test-profile',
    join: async (...parts: string[]) => parts.join('/'),
}));
import { makeAppSettings } from '../../../test/h18-fixtures';
import { ragService } from '../../../services/ragService';

vi.mock('../../../services/ragService', () => ({
    ragService: { indexAttachedPdf: vi.fn(async () => ({ success: true, chunksCount: 1 })) },
}));

// ─── Module mocks (must be declared before importing component) ──
const mockRecorderInstance = {
    openStream: vi.fn(async () => undefined),
    onChunk: vi.fn(),
    enablePersistence: vi.fn(),
    start: vi.fn(async () => undefined),
    pause: vi.fn(),
    resume: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    getInputDeviceInfo: vi.fn(() => ({
        deviceId: 'mock-device',
        label: 'Mock Microphone',
        sampleRate: 48_000,
    })),
    flushPersistenceNow: vi.fn(async () => true),
    mediaStream: null as unknown,
};

vi.mock('../../../services/audioRecorder', () => ({
    AudioRecorder: class MockAudioRecorder {
        constructor() {
            return mockRecorderInstance;
        }
    },
}));

vi.mock('../../../services/transcriptionService', () => ({
    transcriptionService: {
        detachSubtitleBridge: vi.fn(),
        getBacklogSec: vi.fn(() => 0),
        setLectureId: vi.fn(),
        start: vi.fn(async () => undefined),
        stop: vi.fn(async () => undefined),
        pause: vi.fn(),
        resume: vi.fn(),
        addAudioChunk: vi.fn(),
        clear: vi.fn(),
        setLanguages: vi.fn(),
    },
}));

// storageService — return canned lecture / course / settings.
vi.mock('../../../services/storageService', () => ({
    storageService: {
        getLecture: vi.fn(async () => ({
            id: 'L1',
            course_id: 'C1',
            title: 'Test Lecture',
            date: '2026-04-28',
            duration: 0,
            status: 'completed',
            created_at: '2026-04-28T00:00:00.000Z',
            updated_at: '2026-04-28T00:00:00.000Z',
            is_deleted: false,
        })),
        getCourse: vi.fn(async () => ({
            id: 'C1',
            user_id: 'user-1',
            title: 'Test Course',
            created_at: '2026-04-28T00:00:00.000Z',
            updated_at: '2026-04-28T00:00:00.000Z',
            is_deleted: false,
        })),
        getAppSettings: vi.fn(async () => ({
            appearance: { recordingLayout: 'A' },
        })),
        saveAppSettings: vi.fn(async () => undefined),
        saveLecture: vi.fn(async () => undefined),
        updateLectureStatus: vi.fn(async () => undefined),
        saveSubtitles: vi.fn(async () => undefined),
    },
}));

// toastService — silent.
vi.mock('../../../services/toastService', () => ({
    toastService: {
        info: vi.fn(),
        success: vi.fn(),
        warning: vi.fn(),
        error: vi.fn(),
    },
}));

vi.mock('../../PDFViewer', () => ({
    default: ({ pdfData }: { pdfData: ArrayBuffer }) => <div>PDF bytes {pdfData.byteLength}</div>,
}));

vi.mock('../FloatingNotesPanel', () => ({
    default: ({ lectureId }: { lectureId: string }) => <div>Notes for {lectureId}</div>,
}));

// Inspect the exact sentence handed to persistence.
vi.mock('../../../services/examMarksStore', () => ({
    addExamMark: vi.fn(),
    getExamMarks: vi.fn(() => []),
}));

// ─── Imports (after mocks) ───────────────────────────────────────────
import H18RecordingPage from '../H18RecordingPage';
import ConfirmDialog from '../../ConfirmDialog';
import { addExamMark, getExamMarks } from '../../../services/examMarksStore';
import { toastService } from '../../../services/toastService';
import { transcriptionService } from '../../../services/transcriptionService';
import { recordingSessionService } from '../../../services/recordingSessionService';
import { subtitleService } from '../../../services/subtitleService';
import { confirmService } from '../../../services/confirmService';
import { storageService } from '../../../services/storageService';

beforeEach(() => {
    recordingSessionService.reset();
    subtitleService.clear();
    vi.clearAllMocks();
});

afterEach(() => {
    vi.restoreAllMocks();
    recordingSessionService.reset();
    // Drain any pending confirm so it doesn't bleed into the next test.
    if (confirmService.current()) confirmService.dismiss();
});

/** Drain async tasks queued by `useEffect` setState calls so DOM has the
 *  latest state. The component awaits Promise.all(getLecture/getCourse) at
 *  mount which is two microtasks — flush both. */
async function flushAsync() {
    // Two awaits: one for the inner Promise.all resolution, one for the
    // `setState` triggered re-render to flush.
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
}

describe('H18RecordingPage — draft lifecycle', () => {
    async function renderDraft() {
        const original = await storageService.getLecture('L1');
        vi.mocked(storageService.getLecture).mockResolvedValueOnce({ ...original!, status: 'draft' });
        render(<H18RecordingPage courseId="C1" lectureId="L1" onBack={vi.fn()} />);
        await flushAsync();
        return screen.getByRole('button', { name: /開始錄音/ });
    }

    it('promotes only on explicit start and before the recorder starts', async () => {
        const start = vi.spyOn(recordingSessionService, 'start').mockResolvedValue();
        const button = await renderDraft();
        expect(storageService.updateLectureStatus).not.toHaveBeenCalled();
        expect(start).not.toHaveBeenCalled();
        fireEvent.click(button);
        expect(button).toBeDisabled();
        await act(flushAsync);
        expect(storageService.updateLectureStatus).toHaveBeenCalledExactlyOnceWith('L1', 'recording');
        expect(start).toHaveBeenCalledExactlyOnceWith('C1', 'L1', undefined);
        expect(storageService.updateLectureStatus).toHaveBeenCalledBefore(start);
    });

    it('restores the draft and allows retry when microphone startup fails', async () => {
        vi.spyOn(recordingSessionService, 'start').mockRejectedValueOnce(new Error('no microphone'));
        const button = await renderDraft();
        fireEvent.click(button);
        await act(flushAsync);
        expect(vi.mocked(storageService.updateLectureStatus).mock.calls).toEqual([
            ['L1', 'recording'], ['L1', 'draft'],
        ]);
        expect(button).toBeEnabled();
    });

    it('does not record if the draft status change cannot be persisted', async () => {
        const start = vi.spyOn(recordingSessionService, 'start').mockResolvedValue();
        vi.mocked(storageService.updateLectureStatus).mockRejectedValueOnce(new Error('save failed'));
        const button = await renderDraft();
        fireEvent.click(button);
        await act(flushAsync);
        expect(storageService.updateLectureStatus).toHaveBeenCalledTimes(1);
        expect(start).not.toHaveBeenCalled();
        expect(button).toBeEnabled();
    });
});

describe('H18RecordingPage — singleton state on mount', () => {
    it('starts a new lecture at zero after the previous session ended', async () => {
        recordingSessionService._setStateForTest({
            status: 'stopped', stopPhase: 'done', lectureId: 'previous', courseId: 'C1',
            elapsed: 174, currentText: 'Previous lecture',
        });
        const start = vi.spyOn(recordingSessionService, 'start').mockResolvedValue();
        render(<H18RecordingPage courseId="C1" lectureId="L1" onBack={vi.fn()} />);
        await flushAsync();
        expect(screen.queryByText('已結束')).toBeNull();
        expect(screen.queryByText('Previous lecture')).toBeNull();
        expect(screen.getByText('00:00')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: /開始錄音/ }));
        expect(start).toHaveBeenCalledWith('C1', 'L1', undefined);
    });

    it.each(['paused', 'recording', 'stopping'] as const)(
        'prevents controlling another lecture while it is %s',
        async status => {
            recordingSessionService._setStateForTest({
                status, lectureId: 'previous', courseId: 'C1', elapsed: 174,
            });
            render(<H18RecordingPage courseId="C1" lectureId="L1" onBack={vi.fn()} />);
            await flushAsync();
            expect(screen.getByRole('button', { name: '另一堂課尚未結束' })).toBeDisabled();
            expect(screen.getByRole('button', { name: /結束.*儲存/ })).toBeDisabled();
            expect(screen.queryByText('02:54')).toBeNull();
        },
    );

    it('mount when singleton status=idle → renders idle UI (start button + empty subtitle hint)', async () => {
        render(
            <H18RecordingPage courseId="C1" lectureId="L1" onBack={() => {}} />,
        );
        await flushAsync();

        // Idle 狀態 transport 按鈕文字
        expect(screen.getByText(/尚未錄音/)).toBeVisible();
        expect(
            screen.getByRole('button', { name: /開始錄音/ }),
        ).toBeInTheDocument();
        // 字幕區的提示
        expect(
            screen.getByText(/開始錄音後，英文字幕會顯示在這裡/),
        ).toBeInTheDocument();
    });

    it('mount when singleton status=recording → renders recording UI + elapsed', async () => {
        // Pre-flip singleton before mount so the hook reads it on first render.
        recordingSessionService._setStateForTest({
            status: 'recording',
            lectureId: 'L1',
            courseId: 'C1',
            elapsed: 65, // → "01:05"
            sessionStartMs: Date.now() - 65_000,
        });

        render(
            <H18RecordingPage courseId="C1" lectureId="L1" onBack={() => {}} />,
        );
        await flushAsync();

        // Transport button while recording shows "暫停"
        expect(screen.getByRole('button', { name: '暫停' })).toBeInTheDocument();
        // Elapsed format MM:SS in transport indicator
        expect(screen.getAllByText('01:05').length).toBeGreaterThan(0);
    });

    it('mount when singleton status=paused → renders PAUSED tag + 繼續錄 button', async () => {
        recordingSessionService._setStateForTest({
            status: 'paused',
            lectureId: 'L1',
            courseId: 'C1',
            elapsed: 30,
            sessionStartMs: Date.now() - 30_000,
        });

        render(
            <H18RecordingPage courseId="C1" lectureId="L1" onBack={() => {}} />,
        );
        await flushAsync();

        // PAUSED hero badge
        expect(screen.getByLabelText('已暫停')).toBeInTheDocument();
        // Transport 按鈕在 paused 狀態文字 = "繼續錄"
        expect(
            screen.getByRole('button', { name: '繼續錄' }),
        ).toBeInTheDocument();
    });
});

describe('H18RecordingPage — paused recording and exam marks', () => {
    async function mountRecording() {
        recordingSessionService._setStateForTest({
            status: 'recording', lectureId: 'L1', courseId: 'C1', elapsed: 60,
            sessionStartMs: Date.now() - 60_000,
        });
        render(<><H18RecordingPage courseId="C1" lectureId="L1" onBack={vi.fn()} /><ConfirmDialog /></>);
        await act(flushAsync);
    }

    it('keeps a paused recording paused until the user explicitly resumes', async () => {
        const resume = vi.spyOn(recordingSessionService, 'resume');
        const stop = vi.spyOn(recordingSessionService, 'stop');
        await mountRecording();
        fireEvent.click(screen.getByRole('button', { name: '暫停' }));
        fireEvent.click(screen.getByRole('button', { name: /結束.*儲存/ }));
        expect(screen.queryByRole('button', { name: '繼續錄音' })).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: '維持暫停' }));
        await act(flushAsync);
        expect(screen.queryByRole('dialog')).toBeNull();
        expect(screen.getByLabelText('已暫停')).toBeVisible();
        expect(recordingSessionService.getState().status).toBe('paused');
        expect(resume).not.toHaveBeenCalled();
        expect(stop).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole('button', { name: '繼續錄' }));
        await act(flushAsync);
        expect(recordingSessionService.getState().status).toBe('recording');
    });

    it.each(['both', 'zh'] as const)('saves and previews the visible committed caption in %s mode', async mode => {
        const settings = makeAppSettings();
        settings.subtitle.display_mode = mode;
        vi.mocked(storageService.getAppSettings).mockResolvedValueOnce(settings);
        await mountRecording();
        act(() => subtitleService.addSegment({
            id: 'a', roughText: 'English speech', displayText: 'English speech',
            displayTranslation: '英語演說', source: 'rough', startTime: 0, endTime: 100,
        }));
        const text = mode === 'zh' ? '英語演說' : 'English speech';
        expect(screen.getByText(text)).toBeVisible();
        fireEvent.click(screen.getByRole('button', { name: /標記考點/ }));
        expect(addExamMark).toHaveBeenCalledWith('L1', expect.objectContaining({ elapsedSec: 60, text }));
        expect(toastService.info).toHaveBeenCalledWith('已標記考點', expect.stringContaining(text));
    });

    it('marks only the time while captions lag behind the speaker', async () => {
        await mountRecording();
        act(() => subtitleService.addSegment({
            id: 'a', roughText: 'Earlier sentence', displayText: 'Earlier sentence',
            source: 'rough', startTime: 0, endTime: 100,
        }));
        vi.mocked(transcriptionService.getBacklogSec).mockReturnValueOnce(40);
        fireEvent.click(screen.getByRole('button', { name: /標記考點/ }));
        expect(addExamMark).toHaveBeenCalledWith('L1', expect.objectContaining({ elapsedSec: 60, text: '' }));
        expect(toastService.info).toHaveBeenCalledWith('已標記時間', expect.stringContaining('字幕還沒跟上'));
        expect(toastService.info).not.toHaveBeenCalledWith(expect.anything(), expect.stringContaining('Earlier sentence'));
    });

    it('distinguishes an empty time mark, a duplicate and a failed write', async () => {
        await mountRecording();
        const button = screen.getByRole('button', { name: /標記考點/ });
        vi.mocked(addExamMark).mockReturnValueOnce('saved').mockReturnValueOnce('duplicate').mockReturnValueOnce('failed');
        vi.mocked(getExamMarks).mockReturnValueOnce([{ elapsedSec: 60, text: '', markedAtMs: 12 }]);
        fireEvent.click(button);
        expect(toastService.info).toHaveBeenCalledWith('已標記時間', expect.stringContaining('共 1 個標記'));
        fireEvent.click(button);
        expect(toastService.info).toHaveBeenCalledWith('這個時間附近已有考點', expect.any(String));
        fireEvent.click(button);
        expect(toastService.info).toHaveBeenCalledTimes(2);
    });
});

describe('H18RecordingPage — layout, materials and live captions', () => {
    it.each(['en', 'zh', 'both', undefined] as const)(
        'uses subtitle display mode %s and keeps untranslated speech visible',
        async mode => {
            const settings = makeAppSettings();
            if (mode) settings.subtitle.display_mode = mode;
            settings.subtitle.font_size = 20;
            vi.mocked(storageService.getAppSettings).mockResolvedValueOnce(mode ? settings : null);
            recordingSessionService._setStateForTest({ status: 'recording', lectureId: 'L1', courseId: 'C1' });
            subtitleService.addSegment({
                id: 'a', roughText: 'English speech', displayText: 'English speech',
                source: 'rough', startTime: 0, endTime: 100,
            });
            render(<H18RecordingPage courseId="C1" lectureId="L1" onBack={vi.fn()} />);
            await flushAsync();
            const source = screen.getByText('English speech');
            if (mode) expect(source).toHaveStyle({ fontSize: '20px' });
            act(() => subtitleService.updateSegment('a', { displayTranslation: '英語演說' }));
            expect(screen.queryAllByText('English speech')).toHaveLength(mode === 'zh' ? 0 : 1);
            expect(screen.queryAllByText('英語演說')).toHaveLength(mode === 'en' ? 0 : 1);
        },
    );

    it('uses subtitle focus on a blank first run and keeps notes and PDF import accessible', async () => {
        vi.mocked(storageService.getAppSettings).mockResolvedValueOnce(null);
        render(<H18RecordingPage courseId="C1" lectureId="L1" onBack={vi.fn()} />);
        await flushAsync();
        expect(screen.getByRole('button', { name: '字幕專注' })).toHaveAttribute('aria-pressed', 'true');
        expect(screen.queryByText(/留白|P6\.x|Parakeet|影片預覽/)).toBeNull();
        expect(screen.queryByRole('button', { name: '影片' })).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: /筆記/ }));
        expect(screen.getByText('Notes for L1')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: /匯入教材/ }));
        await flushAsync();
        expect(open).toHaveBeenCalledTimes(1);
        expect(storageService.saveLecture).not.toHaveBeenCalled();
        expect(storageService.saveAppSettings).not.toHaveBeenCalled();
    });

    it('opens a newly selected PDF even in subtitle focus without changing the saved preference', async () => {
        render(<H18RecordingPage courseId="C1" lectureId="L1" onBack={vi.fn()} />);
        await flushAsync();
        fireEvent.click(screen.getByRole('button', { name: '字幕專注' }));
        await flushAsync();
        vi.mocked(storageService.saveAppSettings).mockClear();
        vi.mocked(open).mockResolvedValueOnce('D:/Documents/lesson.pdf');
        vi.mocked(readFile).mockResolvedValueOnce(new Uint8Array([1, 2, 3]));
        fireEvent.click(screen.getByRole('button', { name: /匯入教材/ }));
        expect(await screen.findByText('PDF bytes 3')).toBeInTheDocument();
        expect(storageService.saveAppSettings).not.toHaveBeenCalled();
    });

    it('honors explicit dual-pane preference, reads a user-selected PDF and keeps newer audio metadata', async () => {
        render(<H18RecordingPage courseId="C1" lectureId="L1" onBack={vi.fn()} />);
        await flushAsync();
        expect(screen.getByRole('button', { name: '雙欄' })).toHaveAttribute('aria-pressed', 'true');
        const latest = await storageService.getLecture('L1');
        vi.mocked(storageService.getLecture).mockResolvedValueOnce({ ...latest!, duration: 72, audio_path: 'saved.wav' });
        vi.mocked(open).mockResolvedValueOnce('D:/Documents/lesson.pdf');
        vi.mocked(readFile).mockResolvedValueOnce(new Uint8Array([1, 2, 3]));
        fireEvent.click(screen.getByRole('button', { name: '選擇 PDF' }));
        expect(await screen.findByText('PDF bytes 3')).toBeInTheDocument();
        expect(readFile).toHaveBeenCalledWith('D:/Documents/lesson.pdf');
        const path = expect.stringMatching(/^D:\/test-profile\/lecture-pdfs\/[^/]+\/lesson\.pdf$/);
        expect(writeFile).toHaveBeenCalledWith(path, new Uint8Array([1, 2, 3]), { createNew: true });
        expect(ragService.indexAttachedPdf).toHaveBeenCalledWith(
            'L1', path, new Uint8Array([1, 2, 3]).buffer,
        );
        expect(storageService.saveLecture).toHaveBeenCalledWith(expect.objectContaining({
            id: 'L1', pdf_path: path, duration: 72, audio_path: 'saved.wav',
        }));
        const viewer = screen.getByText('PDF bytes 3');
        fireEvent.click(screen.getByRole('button', { name: '字幕專注' }));
        await flushAsync();
        expect(viewer).not.toBeVisible();
        expect(screen.getByText('PDF bytes 3')).toBe(viewer);
        expect(screen.getByRole('button', { name: 'lesson.pdf' })).toBeEnabled();
        expect(storageService.saveAppSettings).toHaveBeenCalledWith(expect.objectContaining({
            appearance: expect.objectContaining({ recordingLayout: 'B' }),
        }));
        fireEvent.click(screen.getByRole('button', { name: '雙欄' }));
        await flushAsync();
        expect(viewer).toBeVisible();
    });

    it('does not save a lecture snapshot if a stop begins with the picker open', async () => {
        recordingSessionService._setStateForTest({ status: 'recording', lectureId: 'L1', courseId: 'C1' });
        render(<H18RecordingPage courseId="C1" lectureId="L1" onBack={vi.fn()} />);
        await flushAsync();
        vi.mocked(open).mockResolvedValueOnce('D:/Documents/lesson.pdf');
        fireEvent.click(screen.getByRole('button', { name: /匯入教材/ }));
        expect(screen.getByRole('button', { name: /結束.*儲存/ })).toBeDisabled();
        act(() => recordingSessionService._setStateForTest({ status: 'stopping' }));
        await flushAsync();
        expect(storageService.saveLecture).not.toHaveBeenCalled();
    });

    it('checks whether a restored PDF is missing its local index without relinking the lecture', async () => {
        const lecture = await storageService.getLecture('L1');
        vi.mocked(storageService.getLecture).mockResolvedValueOnce({ ...lecture!, pdf_path: 'D:/notes.pdf' });
        vi.mocked(readFile).mockResolvedValueOnce(new Uint8Array([8, 9]));
        render(<H18RecordingPage courseId="C1" lectureId="L1" onBack={vi.fn()} />);
        expect(await screen.findByText('PDF bytes 2')).toBeInTheDocument();
        expect(ragService.indexAttachedPdf).toHaveBeenCalledWith(
            'L1', 'D:/notes.pdf', new Uint8Array([8, 9]).buffer, true,
        );
        expect(storageService.saveLecture).not.toHaveBeenCalled();
    });

    it('offers to reselect a linked PDF after a file grant expires', async () => {
        const lecture = await storageService.getLecture('L1');
        vi.mocked(storageService.getLecture).mockResolvedValueOnce({ ...lecture!, pdf_path: 'D:/notes.pdf' });
        vi.mocked(readFile).mockRejectedValueOnce(new Error('permission expired'));
        vi.mocked(storageService.getAppSettings).mockResolvedValueOnce(null);
        render(<H18RecordingPage courseId="C1" lectureId="L1" onBack={vi.fn()} />);
        expect(await screen.findByText(/無法讀取原始檔案/)).toBeInTheDocument();
        expect(ragService.indexAttachedPdf).not.toHaveBeenCalled();
        expect(screen.getByRole('button', { name: '更換教材' })).toBeEnabled();
        expect(storageService.saveLecture).not.toHaveBeenCalled();
    });

    it('follows caption and translation changes until paused and jumps back when re-enabled', async () => {
        recordingSessionService._setStateForTest({ status: 'recording', lectureId: 'L1', courseId: 'C1' });
        render(<H18RecordingPage courseId="C1" lectureId="L1" onBack={vi.fn()} />);
        await flushAsync();
        const stream = screen.getByRole('log');
        const follow = screen.getByRole('button', { name: /跟隨模式/ });
        const add = (id: string) => subtitleService.addSegment({
            id, roughText: id, displayText: id, source: 'rough', startTime: 0, endTime: 100,
        });
        let height = 1600;
        Object.defineProperty(stream, 'scrollHeight', { get: () => height });
        fireEvent.scroll(stream);
        act(() => { add('first'); add('second'); });
        expect(stream.scrollTop).toBe(1600);
        height = 1800;
        act(() => subtitleService.updateSegment('first', { displayTranslation: '第一句' }));
        expect(stream.scrollTop).toBe(1800);
        fireEvent.click(follow);
        stream.scrollTop = 100;
        act(() => add('third'));
        expect(stream.scrollTop).toBe(100);
        fireEvent.click(follow);
        expect(stream.scrollTop).toBe(1800);
    });
});

describe('H18RecordingPage — unmount does NOT stop singleton', () => {
    it('unmount while singleton status=recording → singleton stays recording (no stop call)', async () => {
        const stopSpy = vi.spyOn(recordingSessionService, 'stop');

        recordingSessionService._setStateForTest({
            status: 'recording',
            lectureId: 'L1',
            courseId: 'C1',
            elapsed: 10,
            sessionStartMs: Date.now() - 10_000,
        });

        const { unmount } = render(
            <H18RecordingPage courseId="C1" lectureId="L1" onBack={() => {}} />,
        );
        await flushAsync();

        unmount();
        await flushAsync();

        // 切頁不停錄音 — singleton.stop 不應被自動觸發
        expect(stopSpy).not.toHaveBeenCalled();
        // 且 singleton state 仍 'recording'
        expect(recordingSessionService.getState().status).toBe('recording');
    });
});

describe('H18RecordingPage — stopPhase progress hints', () => {
    it('stopPhase=transcribe → 顯示「正在收尾字幕…」', async () => {
        recordingSessionService._setStateForTest({
            status: 'stopping',
            stopPhase: 'transcribe',
            lectureId: 'L1',
            courseId: 'C1',
            elapsed: 60,
            sessionStartMs: Date.now() - 60_000,
        });

        render(
            <H18RecordingPage courseId="C1" lectureId="L1" onBack={() => {}} />,
        );
        await flushAsync();

        expect(screen.getByText(/正在收尾字幕/)).toBeInTheDocument();
    });

    it('stopPhase=segment → 顯示「正在儲存錄音…」', async () => {
        recordingSessionService._setStateForTest({
            status: 'stopping',
            stopPhase: 'segment',
            lectureId: 'L1',
            courseId: 'C1',
            elapsed: 60,
            sessionStartMs: Date.now() - 60_000,
        });

        render(
            <H18RecordingPage courseId="C1" lectureId="L1" onBack={() => {}} />,
        );
        await flushAsync();

        expect(screen.getByText(/正在儲存錄音/)).toBeInTheDocument();
    });

    it('stopPhase=index → 顯示「正在儲存字幕…」', async () => {
        recordingSessionService._setStateForTest({
            status: 'stopping',
            stopPhase: 'index',
            lectureId: 'L1',
            courseId: 'C1',
            elapsed: 60,
            sessionStartMs: Date.now() - 60_000,
        });

        render(
            <H18RecordingPage courseId="C1" lectureId="L1" onBack={() => {}} />,
        );
        await flushAsync();

        expect(screen.getByText(/正在儲存字幕/)).toBeInTheDocument();
    });

    it('stopPhase=summary → 顯示「正在更新課堂紀錄…」', async () => {
        recordingSessionService._setStateForTest({
            status: 'stopping',
            stopPhase: 'summary',
            lectureId: 'L1',
            courseId: 'C1',
            elapsed: 60,
            sessionStartMs: Date.now() - 60_000,
        });

        render(
            <H18RecordingPage courseId="C1" lectureId="L1" onBack={() => {}} />,
        );
        await flushAsync();

        expect(screen.getByText(/正在更新課堂紀錄/)).toBeInTheDocument();
        expect(screen.queryByText(/生成摘要/)).toBeNull();
    });

    it('stopPhase=failed → 顯示「儲存失敗 · 已嘗試保留現有字幕」', async () => {
        recordingSessionService._setStateForTest({
            status: 'stopped',
            stopPhase: 'failed',
            lectureId: 'L1',
            courseId: 'C1',
            elapsed: 60,
            sessionStartMs: Date.now() - 60_000,
            error: 'pipeline crashed',
        });

        render(
            <H18RecordingPage courseId="C1" lectureId="L1" onBack={() => {}} />,
        );
        await flushAsync();

        expect(screen.getByText(/儲存失敗/)).toBeInTheDocument();
    });

    it('stopPhase=done → 不顯示任何 progress hint', async () => {
        recordingSessionService._setStateForTest({
            status: 'stopped',
            stopPhase: 'done',
            lectureId: 'L1',
            courseId: 'C1',
            elapsed: 60,
            sessionStartMs: Date.now() - 60_000,
        });

        render(
            <H18RecordingPage courseId="C1" lectureId="L1" onBack={() => {}} />,
        );
        await flushAsync();

        // 'done' 不該出現任何進度文案 (transcribe / segment / index / summary / failed)
        expect(screen.queryByText(/正在收尾字幕/)).toBeNull();
        expect(screen.queryByText(/正在儲存錄音/)).toBeNull();
        expect(screen.queryByText(/正在儲存字幕/)).toBeNull();
        expect(screen.queryByText(/正在更新課堂紀錄/)).toBeNull();
        expect(screen.queryByText(/儲存失敗/)).toBeNull();
    });
});

describe('H18RecordingPage · S3h — 結束按鈕 confirm gate', () => {
    it('shows the final count and saved duration after the live subtitle buffer is cleared', async () => {
        recordingSessionService._setStateForTest({
            status: 'recording', lectureId: 'L1', courseId: 'C1', elapsed: 174,
        });
        subtitleService.addSegment({
            roughText: 'Hello', displayText: 'Hello', source: 'rough', startTime: 0, endTime: 100,
        });
        vi.spyOn(recordingSessionService, 'stop').mockImplementationOnce(async () => {
            // The final sentence is committed after confirmation.
            recordingSessionService._setStateForTest({
                status: 'stopping', stopPhase: 'index',
                segments: Array.from({ length: 52 }, (_, i) => ({
                    id: String(i), lectureId: 'L1', startMs: i * 1000, endMs: (i + 1) * 1000,
                })),
            });
            subtitleService.clear();
        });
        render(<H18RecordingPage courseId="C1" lectureId="L1" onBack={vi.fn()} />);
        await flushAsync();
        fireEvent.click(screen.getByRole('button', { name: /結束.*儲存/ }));
        await act(async () => { confirmService.accept(); });
        expect(screen.getByText('02:54 · 52 句字幕')).toBeInTheDocument();
        const saved = await storageService.getLecture('L1');
        vi.mocked(storageService.getLecture).mockResolvedValueOnce({ ...saved!, duration: 173 });
        act(() => recordingSessionService._setStateForTest({ status: 'stopped', stopPhase: 'done' }));
        expect(await screen.findByText('02:53 · 52 句字幕')).toBeInTheDocument();
        expect(screen.getByText('課堂已儲存')).toBeInTheDocument();
        expect(screen.queryByText(/flush|lecture 狀態|RAG|生成摘要/)).toBeNull();
    });

    it('結束按鈕 → 顯示 confirm dialog (走 confirmService.ask)', async () => {
        recordingSessionService._setStateForTest({
            status: 'recording',
            lectureId: 'L1',
            courseId: 'C1',
            elapsed: 60,
            sessionStartMs: Date.now() - 60_000,
        });
        const askSpy = vi.spyOn(confirmService, 'ask');

        render(
            <H18RecordingPage courseId="C1" lectureId="L1" onBack={() => {}} />,
        );
        await flushAsync();

        const stopBtn = screen.getByRole('button', { name: /結束.*儲存/ });
        stopBtn.click();
        // Yield once so the ask() lands in confirmService.
        await Promise.resolve();

        expect(askSpy).toHaveBeenCalledTimes(1);
        const req = askSpy.mock.calls[0][0];
        expect(req.title).toBe('結束錄音？');
        expect(req.message).not.toContain('摘要');
        expect(req.confirmLabel).toBe('結束');
        expect(req.cancelLabel).toBe('繼續錄音');
    });

    it('confirm cancel → 不呼叫 session.stop（仍在錄音）', async () => {
        recordingSessionService._setStateForTest({
            status: 'recording',
            lectureId: 'L1',
            courseId: 'C1',
            elapsed: 60,
            sessionStartMs: Date.now() - 60_000,
        });
        const stopSpy = vi
            .spyOn(recordingSessionService, 'stop')
            .mockResolvedValue();

        render(
            <H18RecordingPage courseId="C1" lectureId="L1" onBack={() => {}} />,
        );
        await flushAsync();

        screen.getByRole('button', { name: /結束.*儲存/ }).click();
        // Yield so handleStop awaits confirmService.ask().
        await Promise.resolve();
        expect(confirmService.current()).not.toBeNull();

        // 使用者按「繼續錄音」 → dismiss → handleStop 短路。
        confirmService.dismiss();
        await Promise.resolve();
        await Promise.resolve();

        expect(stopSpy).not.toHaveBeenCalled();
    });

    it('confirm OK → 真的 session.stop()', async () => {
        recordingSessionService._setStateForTest({
            status: 'recording',
            lectureId: 'L1',
            courseId: 'C1',
            elapsed: 60,
            sessionStartMs: Date.now() - 60_000,
        });
        const stopSpy = vi
            .spyOn(recordingSessionService, 'stop')
            .mockResolvedValue();

        render(
            <H18RecordingPage courseId="C1" lectureId="L1" onBack={() => {}} />,
        );
        await flushAsync();

        screen.getByRole('button', { name: /結束.*儲存/ }).click();
        await Promise.resolve();
        expect(confirmService.current()).not.toBeNull();

        // 使用者按「結束」 → accept → handleStop 走完 session.stop()。
        confirmService.accept();
        // Two ticks: one for await ask() to resolve, one for await session.stop().
        await Promise.resolve();
        await Promise.resolve();

        expect(stopSpy).toHaveBeenCalledTimes(1);
    });
});

describe('H18RecordingPage · cp75.33 — resume() failure does NOT bubble to React', () => {
    it('paused → click 繼續錄 → session.resume() rejects → no unhandled rejection (warn-logged)', async () => {
        // cp75.25 made recordingSessionService.resume() propagate audio-recorder
        // errors; cp75.33 ensures the H18RecordingPage button handler does NOT
        // swallow the rejection with bare `void` (which would silently lose the
        // signal). Toast is fired inside the service; UI must catch + log only.
        recordingSessionService._setStateForTest({
            status: 'paused',
            lectureId: 'L1',
            courseId: 'C1',
            elapsed: 30,
            sessionStartMs: Date.now() - 30_000,
        });
        const resumeErr = new Error('audioContext failed');
        const resumeSpy = vi
            .spyOn(recordingSessionService, 'resume')
            .mockRejectedValue(resumeErr);
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

        render(
            <H18RecordingPage courseId="C1" lectureId="L1" onBack={() => {}} />,
        );
        await flushAsync();

        const resumeBtn = screen.getByRole('button', { name: '繼續錄' });
        resumeBtn.click();

        // Yield twice for: (1) the click handler to call resume(), (2) the
        // .catch handler to fire after the rejection settles.
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();

        expect(resumeSpy).toHaveBeenCalledTimes(1);
        // The error MUST have been observed in some form — i.e. NOT swallowed
        // by `void`. We assert console.warn was called with the rejection.
        const warnedWithErr = warnSpy.mock.calls.some((c) =>
            c.some(
                (arg) =>
                    arg === resumeErr ||
                    (arg instanceof Error && arg.message === 'audioContext failed'),
            ),
        );
        expect(warnedWithErr).toBe(true);

        warnSpy.mockRestore();
    });
});
