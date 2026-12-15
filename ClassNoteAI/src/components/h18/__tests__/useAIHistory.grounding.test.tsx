import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAIHistory, type AIContext } from '../useAIHistory';
import H18AIDock from '../H18AIDock';
import H18AIPage from '../H18AIPage';
import { saveUserNotes } from '../userNotesStore';
import { resolveCitations } from '../aiGrounding';

const { stream, retrieve, subs, list } = vi.hoisted(() => ({
    stream: vi.fn(), retrieve: vi.fn(), subs: vi.fn(), list: vi.fn(),
}));
vi.mock('../../../services/authService', () => ({
    authService: { getUserIdSegment: () => 'alice', subscribe: () => () => {} },
}));
vi.mock('../../../services/storageService', () => ({
    storageService: {
        getLecture: async (id: string) => ({ id, title: 'Keys', course_id: 'cs', status: 'completed' }),
        getCourse: async (id: string) => ({ id, user_id: 'alice', title: 'CS 101' }),
        listLectures: list,
        getSubtitles: subs,
        getNote: async () => null,
    },
}));
vi.mock('../../../services/recordingSessionService', () => ({
    recordingSessionService: { getState: () => ({ status: 'idle' }) },
}));
vi.mock('../../../services/llm', () => ({ chatStream: stream }));
vi.mock('../../../services/ragService', () => ({
    ragService: { retrieveContext: retrieve, retrieveCourseContext: retrieve },
}));

const ctx: AIContext = { kind: 'lecture', courseId: 'cs', lectureId: 'a', label: 'CS 101 · Keys' };
const course: AIContext = { kind: 'course', courseId: 'cs', label: 'CS 101' };
function hit(lectureId: string, chunkText: string, pageNumber?: number) {
    return { chunk: { lectureId, chunkText, position: 100, sourceType: pageNumber ? 'pdf' : 'transcript', pageNumber } };
}
const pdf = hit('a', 'Unique constraints', 4);
const context = (...chunks: ReturnType<typeof hit>[]) => ({
    formattedContext: chunks.map(r => r.chunk.chunkText).join('\n'), chunks,
});
const prompt = () => JSON.stringify(stream.mock.lastCall?.[0]);

beforeEach(() => {
    localStorage.clear();
    list.mockResolvedValue([
        { id: 'a', course_id: 'cs', title: 'Keys', status: 'completed' },
        { id: 'b', course_id: 'cs', title: 'Queries', status: 'completed' },
        { id: 'c', course_id: 'other', title: 'Private', status: 'completed' },
    ]);
    subs.mockResolvedValue([]);
    retrieve.mockResolvedValue(context(pdf));
    stream.mockImplementation(async function* () { yield 'Use a constraint [來源 1]'; });
});

describe('lecture tutor evidence', () => {
    it('retains substantiated facts when a different part of the question cannot be answered', () => {
        const sources = ['A', 'B', 'C'].map(label => ({ label, text: 'source ' + label }));
        const mixed = resolveCitations('上課 09:00 [來源 1]，下課 11:00。[來源 2]\n地點無法確認。[來源 3]', sources, false);
        expect(mixed.text).toBe('上課 09:00 [來源 1]，下課 11:00。[來源 2]\n地點無法確認。');
        expect(mixed.citations.map(c => c.number)).toEqual([1, 2]);
        expect(mixed.unanswered).toBe(false);
        const partial = resolveCitations('Not provided. [source 2] Starts at 9 [source 1].', sources, true);
        expect(partial.citations).toEqual([{ number: 1, label: 'A', excerpt: undefined }]);
        expect(resolveCitations('資料不足。\n[來源 1]', sources, false).citations).toEqual([]);
    });

    it.each(['page', 'dock'])('shows the matching lecture and excerpt even for the fourth hit in the %s', async surface => {
        retrieve.mockResolvedValue(context(pdf, pdf, pdf, hit('b', 'Joins use keys', 8)));
        stream.mockImplementationOnce(async function* () { yield 'Use JOIN [來源 '; yield '4]'; });
        if (surface === 'dock') {
            render(<H18AIDock open aiContext={course} onClose={() => {}} onExpand={() => {}} />);
        } else {
            render(<H18AIPage aiContext={course} onBack={() => {}} />);
        }
        fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Which SQL operator?' } });
        fireEvent.click(screen.getByRole('button', { name: '送出' }));
        const label = await screen.findByText(/Queries · 講義第 8 頁/);
        expect(label).toHaveAttribute('title', expect.stringContaining('Queries · 講義第 8 頁'));
        fireEvent.click(label);
        expect(screen.getByText('Joins use keys')).toBeVisible();
        expect(screen.queryByText(/Keys · 講義第 4 頁/)).toBeNull();
        expect(prompt()).toContain('[來源 4]');
    });

    it('uses an unambiguous subtitle match for the time, never a character position', async () => {
        retrieve.mockResolvedValue(context(hit('a', 'Unique constraints')));
        subs.mockResolvedValue([{ lecture_id: 'a', text_en: 'Unique constraints are required.', timestamp: 67 }]);
        const { result } = renderHook(() => useAIHistory(ctx));
        await act(() => result.current.send('How?'));
        expect(prompt()).toContain('01:07');
        expect(prompt()).not.toContain('01:40');
        subs.mockResolvedValue([67, 104].map(timestamp => ({ lecture_id: 'a', text_en: 'Unique constraints', timestamp })));
        await act(() => result.current.send('What is a key?'));
        expect(stream.mock.lastCall?.[0][0].content).not.toMatch(/01:07|01:40|01:44/);
    });

    it.each(['No reference', '資料不足，無法確認。[來源 1]', 'Incorrect number [來源 88]', 'offline'])(
        'does not attach a citation when the model returns %s', async response => {
            stream.mockImplementationOnce(async function* () {
                if (response === 'offline') { yield 'partial [來源 1]'; throw new Error('offline'); }
                yield response;
            });
            render(<H18AIPage aiContext={ctx} onBack={() => {}} />);
            fireEvent.change(screen.getByRole('textbox'), { target: { value: 'What?' } });
            fireEvent.click(screen.getByRole('button', { name: '送出' }));
            await screen.findByText(new RegExp(response.split(/[。 \[]/)[0]));
            expect(screen.queryByText(/Keys · 講義第 4 頁/)).toBeNull();
            expect(screen.queryByText(/\[來源/)).toBeNull();
        },
    );

    it('only adds the preceding question for a short follow-up, and only from the same lecture', async () => {
        const hook = renderHook((scope: AIContext) => useAIHistory(scope), { initialProps: ctx });
        await act(() => hook.result.current.send('What is SQL?'));
        await act(() => hook.result.current.send('Which two keys?'));
        expect(retrieve.mock.lastCall?.[0]).toBe('Which two keys?');
        await act(() => hook.result.current.send('那第二個呢？'));
        expect(retrieve.mock.lastCall?.[0]).toContain('Which two keys?');
        expect(retrieve.mock.lastCall?.[0]).not.toContain('SQL');
        hook.rerender({ ...ctx, lectureId: 'b' });
        await act(() => hook.result.current.send('那第二個呢？'));
        expect(retrieve.mock.lastCall?.[0]).toBe('那第二個呢？');
    });

    it('does not treat an independent why-question as an elliptical follow-up', async () => {
        const { result } = renderHook(() => useAIHistory(ctx));
        await act(() => result.current.send('What is SQL?'));
        for (const question of ['Why is primary key uniqueness required?', '為什麼資料庫需要索引？']) {
            await act(() => result.current.send(question));
            expect(retrieve.mock.lastCall?.[0]).toBe(question);
        }
    });

    it('does not invent a global answer about a user’s private notes', async () => {
        const { result } = renderHook(() => useAIHistory());
        await act(() => result.current.send('Summarize my notes.'));
        expect(stream).not.toHaveBeenCalled();
        expect(result.current.msgs.slice(-1)[0].text).toContain('選擇課程或課堂');
    });

    it('distinguishes unavailable retrieval from no relevant hits and labels fallback speech', async () => {
        retrieve.mockRejectedValueOnce(new Error('index unavailable')).mockResolvedValueOnce(context());
        subs.mockResolvedValue([{ lecture_id: 'a', text_en: 'Keys', timestamp: 66 }]);
        const { result } = renderHook(() => useAIHistory(ctx));
        await act(() => result.current.send('What was the subject?'));
        expect(JSON.stringify(result.current.msgs.slice(-1))).toContain('索引檢索失敗');
        expect(prompt()).toContain('01:06');
        await act(() => result.current.send('Repeat'));
        expect(JSON.stringify(result.current.msgs.slice(-1))).toContain('未找到相符的索引');
    });

    it('includes personal text only on an explicit request and excludes it from later prompts', async () => {
        saveUserNotes('a', 'remember to practice joins');
        saveUserNotes('c', 'foreign course text');
        stream.mockImplementationOnce(async function* () { yield 'remember to practice joins [來源 1]'; });
        const { result } = renderHook(() => useAIHistory(course));
        await act(() => result.current.send('我的手寫筆記提到什麼？'));
        expect(prompt()).toContain('remember to practice joins');
        expect(prompt()).not.toContain('foreign course text');
        await act(() => result.current.send('不要讀我的筆記，說明 SQL'));
        expect(prompt()).not.toContain('remember to practice joins');
        await act(() => result.current.send('請整理今天的重點'));
        expect(prompt()).not.toContain('remember to practice joins');
    });

    it.each(['我不希望你讀取我的筆記。', 'Please do not refer to my notes.', 'I prefer not to use my notes.'])(
        'does not attach personal notes when the user declines in %s', async question => {
            saveUserNotes('a', 'private note text');
            const { result } = renderHook(() => useAIHistory(ctx));
            await act(() => result.current.send(question));
            expect(prompt()).not.toContain('private note text');
        },
    );

    it('does not answer a request about missing personal notes from a PDF', async () => {
        const { result } = renderHook(() => useAIHistory(ctx));
        await act(() => result.current.send('What do my notes say?'));
        expect(stream).not.toHaveBeenCalled();
        expect(result.current.msgs.slice(-1)[0].text).toContain('個人筆記');
    });

    it('does not label timestamp-only subtitles as evidence', async () => {
        retrieve.mockResolvedValue(context());
        subs.mockResolvedValue([{ lecture_id: 'a', timestamp: 34, text_en: '   ' }]);
        const { result } = renderHook(() => useAIHistory(ctx));
        await act(() => result.current.send('Explain'));
        expect(stream).not.toHaveBeenCalled();
    });

    it('rejects another lecture even if an index returns an unexpected result', async () => {
        retrieve.mockResolvedValue(context(hit('c', 'other account private material', 8)));
        const { result } = renderHook(() => useAIHistory(ctx));
        await act(() => result.current.send('Show me the contents'));
        expect(stream).not.toHaveBeenCalled();
    });
});
