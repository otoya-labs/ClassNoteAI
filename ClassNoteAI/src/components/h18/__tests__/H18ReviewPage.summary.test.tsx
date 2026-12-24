/**
 * H18ReviewPage summary streaming + retry tests · Phase 7 Sprint 2 R3
 *
 * 涵蓋 S2.4 (streaming summary subscribe) + S2.6 (retry button) + S2.7
 * (cancel-on-regen) + S2.10 (lecture.status='failed'/'stopping' UI).
 *
 *   1. summary task running → 顯示「✦ 摘要生成中 · 約 X%」
 *   2. summary task done → reload note + render note.summary
 *   3. summary task failed → 顯示「✦ 失敗 · 重試」 button
 *   4. retry button → cancel 舊 task + start 新 task (spy taskTracker)
 *   5. 重新生成 button → cancel running summarize + start 新
 *   6. lecture.status='failed' → 顯示 hero failed banner
 *   7. lecture.status='completed' → 不顯示 failed banner
 *   8. lecture.status='stopping' → 顯示 stopping hint
 *
 * 由於 H18ReviewPage 是 600+ 行 component，我們 mock 掉所有外部 service
 * (storageService / examMarksStore / audioPathService / userNotesStore /
 * llm/tasks / convertFileSrc) 跟 RecoveryHintBanner /
 * H18RecordingPage，只留下 taskTrackerService + recordingSessionService
 * 真 singleton 跑（直接驗其互動）。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent, act, within } from '@testing-library/react';
import type { Lecture, Note, Subtitle, Course } from '../../../types';
import { open } from '@tauri-apps/plugin-dialog';
import { readFile } from '@tauri-apps/plugin-fs';
vi.mock('@tauri-apps/api/path', () => ({
    appDataDir: async () => 'D:/test-profile',
    join: async (...parts: string[]) => parts.join('/'),
}));
import { ragService } from '../../../services/ragService';

// ─── Mocks (must be before component import) ─────────────────────────

vi.mock('../../../services/ragService', () => ({
    ragService: { indexAttachedPdf: vi.fn(async () => ({ success: true, chunksCount: 1 })) },
}));
vi.mock('../../PDFViewer', () => ({
    default: ({ pdfData }: { pdfData: ArrayBuffer }) => <div>PDF bytes {pdfData.byteLength}</div>,
}));

const mockLecture = (status: Lecture['status']): Lecture => ({
    id: 'L1',
    course_id: 'C1',
    title: 'Test Lecture',
    date: '2026-04-28',
    duration: 600,
    status,
    created_at: '2026-04-28T00:00:00.000Z',
    updated_at: '2026-04-28T00:00:00.000Z',
    is_deleted: false,
});

const mockCourse: Course = {
    id: 'C1',
    user_id: 'user-1',
    title: 'Test Course',
    created_at: '2026-04-28T00:00:00.000Z',
    updated_at: '2026-04-28T00:00:00.000Z',
    is_deleted: false,
};

const mockSubtitles: Subtitle[] = [
    {
        id: 'sub-1',
        lecture_id: 'L1',
        timestamp: 0,
        text_en: 'Hello world this is a test sentence used to drive a long enough transcript for summarisation.',
        text_zh: '你好這是測試句子，用來讓逐字稿夠長以驅動摘要產生。',
        type: 'fine',
        created_at: '2026-04-28T00:00:00.000Z',
    },
];

const mockNoteWithSummary = {
    lecture_id: 'L1',
    title: 'Test Lecture',
    summary: '這堂課重點摘要 — 測試固定字串。',
    sections: [],
    qa_records: [],
    generated_at: '2026-04-28T01:00:00.000Z',
} satisfies Note;

let currentLectureStatus: Lecture['status'] = 'completed';
let currentNote: Note | null = null;

vi.mock('../../../services/storageService', () => ({
    storageService: {
        getLecture: vi.fn(async () => mockLecture(currentLectureStatus)),
        saveLecture: vi.fn(async () => {}),
        listCourses: vi.fn(async () => [mockCourse]),
        getCourse: vi.fn(async () => mockCourse),
        getSubtitles: vi.fn(async () => mockSubtitles),
        getNote: vi.fn(async () => currentNote),
        saveNote: vi.fn(async (n: Note) => {
            currentNote = n;
        }),
        getAppSettings: vi.fn(async () => ({
            translation: { target_language: 'zh-TW' },
        })),
    },
}));

// audioPathService — never resolves so audio tab stays in "no audio".
vi.mock('../../../services/audioPathService', () => ({
    resolveOrRecoverAudioPath: vi.fn(async () => ({ resolvedPath: null })),
}));

// convertFileSrc — short-circuit.
vi.mock('@tauri-apps/api/core', () => ({
    convertFileSrc: vi.fn((p: string) => `tauri://${p}`),
}));

// userNotesStore — empty notes draft.
vi.mock('../userNotesStore', () => ({
    loadUserNotes: vi.fn(() => ''),
    saveUserNotes: vi.fn(),
    subscribeUserNotes: vi.fn(() => () => {}),
}));

// examMarksStore — empty marks.
vi.mock('../../../services/examMarksStore', async importOriginal => ({
    ...await importOriginal<typeof import('../../../services/examMarksStore')>(),
    getExamMarks: vi.fn(() => []),
    subscribeExamMarks: vi.fn(() => () => {}),
}));

// llm/tasks — mock summarizeStream + summarize + segmentSections.
// Default: yield one delta + done; segmenter returns null so the path
// falls back to summary's ## headings (matches pre-cp75.17 behaviour
// these tests were written against).
//
// cp75.32 — added generateQA + extractActionItems stubs returning [] so
// existing summary tests are unaffected (they only assert summary state,
// not Q&A). Tests that want to verify Q&A wiring can override per-test.
vi.mock('../../../services/llm/registry', () => ({
    resolveActiveProvider: vi.fn(async () => ({})),
}));

vi.mock('../../../services/llm/tasks', () => ({
    summarizeStream: vi.fn(async function* () {
        yield { phase: 'reduce-delta', delta: '## 摘要\n' };
        yield { phase: 'reduce-delta', delta: '本堂課重點...' };
        yield { phase: 'done', fullText: '## 摘要\n本堂課重點...' };
    }),
    summarize: vi.fn(async () => '## 摘要\n本堂課重點...'),
    segmentSections: vi.fn(async () => null),
    generateQA: vi.fn(async () => []),
    extractActionItems: vi.fn(async () => []),
}));

// H18RecordingPage — when status='recording' it renders this; we mock it.
vi.mock('../H18RecordingPage', () => ({
    default: () => <div data-testid="recording-page" />,
}));

// RecoveryHintBanner — gates on localStorage flag, but mock to noop.
vi.mock('../RecoveryHintBanner', () => ({
    RecoveryHintBanner: () => null,
}));

// ─── Imports (after mocks) ───────────────────────────────────────────
import H18ReviewPage from '../H18ReviewPage';
import { loadUserNotes, saveUserNotes } from '../userNotesStore';
import { resolveActiveProvider } from '../../../services/llm/registry';
import { storageService } from '../../../services/storageService';
import { getExamMarks } from '../../../services/examMarksStore';
import { resolveOrRecoverAudioPath } from '../../../services/audioPathService';
import { taskTrackerService } from '../../../services/taskTrackerService';
import { recordingSessionService } from '../../../services/recordingSessionService';

beforeEach(() => {
    taskTrackerService.reset();
    recordingSessionService.reset();
    currentLectureStatus = 'completed';
    currentNote = null;
    vi.clearAllMocks();
});

afterEach(() => {
    vi.mocked(getExamMarks).mockReturnValue([]);
    taskTrackerService.reset();
    recordingSessionService.reset();
});

// Drain async microtasks queued by useEffect setState calls so DOM has
// the latest state. The component awaits Promise.all(getLecture / getCourse
// / getSubtitles / getNote) at mount.
async function flushAsync(times = 4) {
    for (let i = 0; i < times; i++) {
        await act(async () => {
            await new Promise((r) => setTimeout(r, 0));
        });
    }
}

function switchToSummaryTab() {
    const summaryTab = screen.getByRole('button', { name: /AI 摘要/ });
    fireEvent.click(summaryTab);
}

// ─── Tests ──────────────────────────────────────────────────────────

it('links a real picker selection to a completed lecture without captions instead of opening edit', async () => {
    vi.mocked(storageService.getSubtitles).mockResolvedValueOnce([]);
    render(<H18ReviewPage courseId="C1" lectureId="L1" onBack={vi.fn()} />);
    const attach = await screen.findByRole('button', { name: '匯入 PDF 教材' });
    expect(screen.queryByText(/投影片 \/ 影片/)).toBeNull();
    vi.mocked(open).mockResolvedValueOnce(null);
    fireEvent.click(attach);
    await flushAsync();
    expect(storageService.saveLecture).not.toHaveBeenCalled();
    expect(screen.queryByLabelText('標題')).toBeNull();
    vi.mocked(open).mockResolvedValueOnce('D:/lesson.pdf');
    vi.mocked(readFile).mockResolvedValueOnce(new Uint8Array([4, 5]));
    vi.mocked(storageService.getLecture).mockResolvedValueOnce({
        ...mockLecture('completed'), audio_path: 'saved.wav', duration: 240,
    });
    fireEvent.click(screen.getByRole('button', { name: '匯入 PDF 教材' }));
    expect(await screen.findByText('PDF bytes 2')).toBeInTheDocument();
    expect(storageService.saveLecture).toHaveBeenCalledWith(expect.objectContaining({
        pdf_path: expect.stringContaining('test-profile/lecture-pdfs/'), audio_path: 'saved.wav', duration: 240, status: 'completed',
    }));
    expect(ragService.indexAttachedPdf).toHaveBeenCalledWith('L1', expect.stringContaining('/lesson.pdf'), new Uint8Array([4, 5]).buffer);
    expect(screen.getByRole('button', { name: '更換教材' })).toBeEnabled();
});

it('switches between a completed transcript and an existing PDF without rewriting the lecture', async () => {
    vi.mocked(storageService.getLecture).mockResolvedValueOnce({ ...mockLecture('completed'), pdf_path: 'D:/lesson.pdf' });
    vi.mocked(readFile).mockResolvedValueOnce(new Uint8Array([4, 5, 6]));
    render(<H18ReviewPage courseId="C1" lectureId="L1" onBack={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: '閱讀 PDF' }));
    expect(await screen.findByText('PDF bytes 3')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '返回逐字稿' }));
    expect(screen.getByText(/完整逐字稿/)).toBeInTheDocument();
    expect(storageService.saveLecture).not.toHaveBeenCalled();
});

it('preserves the local day and recording timestamp on title edits, then displays a selected date as local', async () => {
    const original = {
        ...mockLecture('completed'),
        date: new Date(2026, 11, 15, 23, 30).toISOString(),
    };
    const renamed = { ...original, title: '改名後的課堂' };
    vi.mocked(storageService.getLecture)
        .mockResolvedValueOnce(original)
        .mockResolvedValueOnce(renamed)
        .mockResolvedValueOnce({ ...renamed, date: '2026-12-20' });
    render(<H18ReviewPage courseId="C1" lectureId="L1" onBack={() => {}} />);
    await flushAsync();
    expect(screen.getByText(/2026\/12\/15/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '編輯課堂' }));
    expect(screen.getByRole('button', { name: '2026-12-15' })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('標題'), { target: { value: renamed.title } });
    fireEvent.click(screen.getByRole('button', { name: '儲存' }));
    await flushAsync();
    expect(storageService.saveLecture).toHaveBeenCalledWith(expect.objectContaining({
        title: renamed.title, date: original.date,
    }));
    expect(screen.getByText(/2026\/12\/15/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '編輯課堂' }));
    fireEvent.click(screen.getByRole('button', { name: '2026-12-15' }));
    expect(screen.getByText('15')).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(screen.getByText('20'));
    fireEvent.click(screen.getByRole('button', { name: '儲存' }));
    await flushAsync();
    expect(storageService.saveLecture).toHaveBeenLastCalledWith(expect.objectContaining({ date: '2026-12-20' }));
    expect(screen.getByText(/2026\/12\/20/)).toBeInTheDocument();
});

describe('H18ReviewPage · playback and transcript navigation', () => {
    const twoRows = [mockSubtitles[0], {
        ...mockSubtitles[0], id: 'sub-2', timestamp: 31, text_en: 'Next sentence', text_zh: '下一句',
    }];
    async function renderReview(audio: boolean) {
        if (audio) {
            vi.mocked(storageService.getLecture).mockResolvedValueOnce({
                ...mockLecture('completed'), audio_path: 'lecture.wav',
            });
        }
        vi.mocked(storageService.getSubtitles).mockResolvedValueOnce(twoRows);
        const { container } = render(<H18ReviewPage courseId="C1" lectureId="L1" onBack={vi.fn()} />);
        await flushAsync();
        return container;
    }
    beforeEach(() => {
        vi.mocked(resolveOrRecoverAudioPath).mockResolvedValue({
            resolvedPath: 'lecture.wav', storedPath: 'lecture.wav', recovered: false,
        });
    });

    it('opens a paused player and lets both mark and question timestamps seek the real audio element', async () => {
        currentNote = {
            ...mockNoteWithSummary,
            qa_records: [{ question: 'First?', answer: 'A', timestamp: 13 }, { question: 'Second?', answer: 'B', timestamp: 31 }],
        };
        vi.mocked(getExamMarks).mockReturnValue([{ elapsedSec: 9.261, text: 'Definition', markedAtMs: 1 }]);
        const container = await renderReview(true);
        fireEvent.click(screen.getByRole('button', { name: '展開播放器' }));
        const audio = container.querySelector('audio')!;
        expect(audio.paused).toBe(true);
        expect(screen.queryByText(/回放中|播放中|NOW PLAYING/)).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: 'Q&A · 2 題／1 考點' }));
        fireEvent.click(screen.getByRole('button', { name: /⚑ 00:09/ }));
        expect(audio.currentTime).toBe(9.261);
        fireEvent.click(screen.getByRole('button', { name: 'Q · 00:13' }));
        expect(audio.currentTime).toBe(13);
        fireEvent.click(screen.getByRole('button', { name: '關閉播放器' }));
        expect(container.querySelector('audio')).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: '展開播放器' }));
        expect(container.querySelector('audio')!.currentTime).toBe(13);
    });

    it('shows the caption spoken at a mark that was made while captions lagged', async () => {
        currentNote = mockNoteWithSummary;
        vi.mocked(getExamMarks).mockReturnValue([{ elapsedSec: 40, text: '', markedAtMs: 1 }]);
        await renderReview(true);
        fireEvent.click(screen.getByRole('button', { name: /1 考點/ }));
        expect(screen.getByRole('button', { name: /⚑ 00:40/ })).toHaveTextContent('下一句');
    });

    it('locates the first caption of a chapter without original audio, even on repeated clicks', async () => {
        currentNote = { ...mockNoteWithSummary, sections: [
            { title: 'First chapter', content: '', timestamp: 0 },
            { title: 'Second chapter', content: '', timestamp: 30 },
        ] };
        await renderReview(false);
        expect(screen.getByText(/無原始錄音/)).toBeVisible();
        expect(screen.getByRole('button', { name: '無音訊' })).toBeDisabled();
        const scroll = vi.mocked(Element.prototype.scrollIntoView);
        scroll.mockClear();
        const chapter = screen.getByTitle('Second chapter');
        fireEvent.click(chapter);
        fireEvent.click(chapter);
        expect(scroll).toHaveBeenCalledTimes(2);
        const caption = screen.getByText('下一句');
        expect(scroll.mock.contexts[1]).toBe(caption);
        expect(caption).toHaveAttribute('aria-current', 'true');
    });

    it.each(['EN', '中', '雙語'])('follows playback in %s paragraphs', async language => {
        const container = await renderReview(true);
        fireEvent.click(screen.getByRole('button', { name: language }));
        fireEvent.click(screen.getByRole('button', { name: '展開播放器' }));
        const scroll = vi.mocked(Element.prototype.scrollIntoView);
        scroll.mockClear();
        const audio = container.querySelector('audio')!;
        audio.currentTime = 32;
        fireEvent.timeUpdate(audio);
        const caption = screen.getByText(language === 'EN' ? 'Next sentence' : '下一句');
        expect(caption).toHaveAttribute('aria-current', 'true');
        expect(scroll.mock.contexts).toEqual([caption]);
        fireEvent.click(screen.getByRole('button', { name: /自動跟隨/ }));
        audio.currentTime = 0;
        fireEvent.timeUpdate(audio);
        fireEvent.click(screen.getByRole('button', { name: '關閉播放器' }));
        fireEvent.click(screen.getByRole('button', { name: '展開播放器' }));
        expect(scroll).toHaveBeenCalledTimes(1);
    });

    it('shows untranslated source once with a hint in both paragraph and sentence views', async () => {
        vi.mocked(storageService.getSubtitles).mockResolvedValueOnce([
            { ...mockSubtitles[0], text_zh: '', text_en: 'Untranslated source' },
        ]);
        render(<H18ReviewPage courseId="C1" lectureId="L1" onBack={vi.fn()} />);
        await flushAsync();
        for (const name of ['雙語', '逐句', '段落']) {
            fireEvent.click(screen.getByRole('button', { name }));
            expect(screen.getAllByText('Untranslated source')).toHaveLength(1);
            expect(screen.getByText('尚無譯文')).toBeVisible();
        }
    });
});

describe('H18ReviewPage · local review without cloud AI', () => {
    beforeEach(() => {
        vi.mocked(resolveActiveProvider).mockResolvedValueOnce(null);
    });

    it('offers AI service setup instead of retrying a missing provider', async () => {
        const taskId = taskTrackerService.start({
            kind: 'summarize', label: '生成課堂摘要', lectureId: 'L1',
        });
        taskTrackerService.fail(taskId, '尚未設定 AI 服務');
        const start = vi.spyOn(taskTrackerService, 'start').mockClear();
        render(<H18ReviewPage courseId="C1" lectureId="L1" onBack={() => {}} />);
        await flushAsync();
        switchToSummaryTab();
        expect(screen.queryByRole('alert')).toBeNull();
        expect(screen.queryByRole('button', { name: /重試|生成摘要/ })).toBeNull();
        expect(screen.getByText(/逐字稿會傳送給你選擇的服務/)).toBeInTheDocument();
        expect(screen.queryByText(/llm\.summarize|concept extraction/i)).toBeNull();

        const navigate = vi.fn();
        window.addEventListener('classnote-h18-nav-request', navigate, { once: true });
        fireEvent.click(screen.getByRole('button', { name: /設定 AI 服務/ }));
        expect(navigate).toHaveBeenCalledWith(expect.objectContaining({
            detail: { target: { kind: 'profile', tab: 'cloud' } },
        }));
        expect(start).not.toHaveBeenCalled();
    });

    it('keeps previously saved summaries readable without credentials', async () => {
        currentNote = mockNoteWithSummary;
        render(<H18ReviewPage courseId="C1" lectureId="L1" onBack={() => {}} />);
        await flushAsync();
        switchToSummaryTab();
        expect(screen.getByText(mockNoteWithSummary.summary)).toBeInTheDocument();
    });

    it('returns to typed notes when switching lectures from a summary', async () => {
        const view = render(<H18ReviewPage courseId="C1" lectureId="L1" onBack={() => {}} />);
        await flushAsync();
        switchToSummaryTab();
        vi.mocked(loadUserNotes).mockReturnValueOnce('下一堂課的筆記');
        view.rerender(<H18ReviewPage courseId="C1" lectureId="L2" onBack={() => {}} />);
        expect(await screen.findByText('下一堂課的筆記')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: '筆記' })).toHaveAttribute('aria-pressed', 'true');
    });

    it('saves the last edit even when navigating away before blur or autosave', async () => {
        const view = render(<H18ReviewPage courseId="C1" lectureId="L1" onBack={() => {}} />);
        await flushAsync();
        fireEvent.click(screen.getByRole('button', { name: '✎ 編輯' }));
        const editor = screen.getByRole('textbox', { name: '我的筆記' });
        fireEvent.change(editor, { target: { value: '上課' } });
        fireEvent.change(editor, { target: { value: '上課重點' } });
        view.unmount();
        expect(saveUserNotes).toHaveBeenCalledExactlyOnceWith('L1', '上課重點');
    });

    it('retains source text in sentence mode before translation is available', async () => {
        vi.mocked(storageService.getSubtitles).mockResolvedValueOnce([
            { ...mockSubtitles[0], text_zh: '', text_en: 'Local transcript' },
        ]);
        render(<H18ReviewPage courseId="C1" lectureId="L1" onBack={() => {}} />);
        await flushAsync();
        fireEvent.click(screen.getByRole('button', { name: '逐句' }));
        expect(screen.getByText('Local transcript')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: '雙語' }));
        expect(screen.getAllByText('Local transcript')).toHaveLength(1);
    });
});

describe('H18ReviewPage · summary streaming subscribe (S2.4)', () => {
    it('shows progress hint when an active summarize task matches lectureId', async () => {
        currentNote = null;

        // Pre-register an active task for this lecture before mount so the
        // subscriber sees it on first render.
        const taskId = taskTrackerService.start({
            kind: 'summarize',
            label: '生成課堂摘要',
            lectureId: 'L1',
        });
        taskTrackerService.update(taskId, { progress: 0.45, status: 'running' });

        render(
            <H18ReviewPage courseId="C1" lectureId="L1" onBack={() => {}} />,
        );
        await flushAsync();

        switchToSummaryTab();

        // 「✦ 摘要生成中 · 約 45%」(allow whitespace flexibility)
        expect(
            screen.getByText(/摘要生成中/),
        ).toBeInTheDocument();
        expect(screen.getByText(/45/)).toBeInTheDocument();
    });

    it('reloads note + renders summary text when task transitions to done', async () => {
        currentNote = null;
        const taskId = taskTrackerService.start({
            kind: 'summarize',
            label: '生成課堂摘要',
            lectureId: 'L1',
        });
        taskTrackerService.update(taskId, { status: 'running', progress: 0.5 });

        render(
            <H18ReviewPage courseId="C1" lectureId="L1" onBack={() => {}} />,
        );
        await flushAsync();
        switchToSummaryTab();

        // Now flip to done — but first arm storage so the reload picks
        // up the new note.
        currentNote = mockNoteWithSummary;
        await act(async () => {
            taskTrackerService.complete(taskId);
        });
        await flushAsync();

        expect(
            screen.getByText('這堂課重點摘要 — 測試固定字串。'),
        ).toBeInTheDocument();
    });
});

describe('H18ReviewPage · summary failed retry (S2.6)', () => {
    it('shows error banner with retry button when task is failed', async () => {
        currentNote = null;
        const taskId = taskTrackerService.start({
            kind: 'summarize',
            label: '生成摘要',
            lectureId: 'L1',
        });
        taskTrackerService.update(taskId, { status: 'running' });
        taskTrackerService.fail(taskId, 'rate limit');

        render(
            <H18ReviewPage courseId="C1" lectureId="L1" onBack={() => {}} />,
        );
        await flushAsync();
        switchToSummaryTab();

        expect(screen.getByRole('alert')).toHaveTextContent(/rate limit/);
        expect(
            screen.getByRole('button', { name: /重試/ }),
        ).toBeInTheDocument();
    });

    it('retry button cancels failed task + starts new summarize task', async () => {
        currentNote = null;
        const failedId = taskTrackerService.start({
            kind: 'summarize',
            label: '生成摘要',
            lectureId: 'L1',
        });
        taskTrackerService.fail(failedId, 'oops');

        const cancelSpy = vi.spyOn(taskTrackerService, 'cancel');
        const startSpy = vi.spyOn(taskTrackerService, 'start');

        render(
            <H18ReviewPage courseId="C1" lectureId="L1" onBack={() => {}} />,
        );
        await flushAsync();
        switchToSummaryTab();

        const retryBtn = screen.getByRole('button', { name: /重試/ });
        await act(async () => {
            fireEvent.click(retryBtn);
        });
        await flushAsync();

        expect(cancelSpy).toHaveBeenCalledWith(failedId);
        expect(startSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                kind: 'summarize',
                lectureId: 'L1',
            }),
        );
    });
});

describe('H18ReviewPage · cancel-on-regen (S2.7)', () => {
    it('regenerate button cancels existing summarize task + starts new', async () => {
        currentNote = mockNoteWithSummary;
        const oldId = taskTrackerService.start({
            kind: 'summarize',
            label: '生成摘要',
            lectureId: 'L1',
        });
        taskTrackerService.update(oldId, { status: 'running' });

        const cancelSpy = vi.spyOn(taskTrackerService, 'cancel');
        const startSpy = vi.spyOn(taskTrackerService, 'start');

        render(
            <H18ReviewPage courseId="C1" lectureId="L1" onBack={() => {}} />,
        );
        await flushAsync();

        // cp75.31 — 「✦ 重新生成」 button moved to top-level header (split
        // button next to ▶ 回放錄音). Click the primary half (which has
        // visible "✦ 重新生成" text), not the chevron (aria-label only).
        const btns = screen.getAllByRole('button');
        const regenBtn = btns.find(
            (b) =>
                b.textContent != null &&
                /^✦?\s*(重新生成|生成摘要|生成中)/.test(
                    b.textContent.trim(),
                ),
        );
        expect(regenBtn).toBeDefined();
        await act(async () => {
            fireEvent.click(regenBtn!);
        });
        await flushAsync();

        expect(cancelSpy).toHaveBeenCalledWith(oldId);
        expect(startSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                kind: 'summarize',
                lectureId: 'L1',
            }),
        );
    });
});

describe('H18ReviewPage · lecture.status banner (S2.10)', () => {
    it('opens the recording controls for drafts', async () => {
        currentLectureStatus = 'draft';
        render(<H18ReviewPage courseId="C1" lectureId="L1" onBack={vi.fn()} />);
        expect(await screen.findByTestId('recording-page')).toBeInTheDocument();
    });

    it('shows hero failed banner when lecture.status="failed"', async () => {
        currentLectureStatus = 'failed';
        render(
            <H18ReviewPage courseId="C1" lectureId="L1" onBack={() => {}} />,
        );
        await flushAsync();

        expect(
            screen.getByText(/此堂課儲存時發生錯誤/),
        ).toBeInTheDocument();
    });

    it('never stops another active recording when regenerating a failed lecture summary', async () => {
        currentLectureStatus = 'failed';
        recordingSessionService._setStateForTest({
            status: 'recording', lectureId: 'L2', courseId: 'C1', elapsed: 60,
        });
        const finalize = vi.spyOn(recordingSessionService, 'mustFinalizeSync').mockResolvedValue(true);
        const start = vi.spyOn(taskTrackerService, 'start');
        try {
            render(<H18ReviewPage courseId="C1" lectureId="L1" onBack={vi.fn()} />);
            await flushAsync();
            fireEvent.click(within(screen.getByRole('alert')).getByRole('button', { name: '重新生成摘要' }));
            await flushAsync();
            expect(finalize).not.toHaveBeenCalled();
            expect(start).toHaveBeenCalledWith(expect.objectContaining({ kind: 'summarize', lectureId: 'L1' }));
            expect(recordingSessionService.getState()).toMatchObject({ status: 'recording', lectureId: 'L2' });
        } finally {
            finalize.mockRestore();
            start.mockRestore();
        }
    });

    it('does NOT show failed banner when lecture.status="completed"', async () => {
        currentLectureStatus = 'completed';
        render(
            <H18ReviewPage courseId="C1" lectureId="L1" onBack={() => {}} />,
        );
        await flushAsync();

        expect(
            screen.queryByText(/此堂課儲存時發生錯誤/),
        ).toBeNull();
    });

    it('shows stopping hint when recording singleton is in stopping state for this lecture', async () => {
        currentLectureStatus = 'completed';
        recordingSessionService._setStateForTest({
            status: 'stopping',
            stopPhase: 'segment',
            lectureId: 'L1',
            courseId: 'C1',
            elapsed: 60,
            sessionStartMs: Date.now() - 60_000,
        });

        render(
            <H18ReviewPage courseId="C1" lectureId="L1" onBack={() => {}} />,
        );
        await flushAsync();

        expect(screen.getByText(/正在儲存課堂/)).toBeInTheDocument();
    });
});
