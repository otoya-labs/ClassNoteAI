import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAIHistory, type AIContext } from '../useAIHistory';
import { loadLastReview, storeLastReview } from '../aiContextDerivation';

const { stream, retrieve, lecture, course, identity } = vi.hoisted(() => ({
    stream: vi.fn(), retrieve: vi.fn(), lecture: vi.fn(), course: vi.fn(), identity: vi.fn(),
}));
vi.mock('../../../services/authService', () => ({
    authService: { getUserIdSegment: identity, subscribe: () => () => {} },
}));
vi.mock('../../../services/storageService', () => ({
    storageService: {
        getLecture: lecture, getCourse: course,
        listLectures: async () => [{ id: 'a', course_id: 'c' }],
    },
}));
vi.mock('../../../services/recordingSessionService', () => ({
    recordingSessionService: { getState: () => ({ status: 'idle' }) },
}));
vi.mock('../../../services/llm', () => ({ chatStream: stream }));
vi.mock('../../../services/ragService', () => ({
    ragService: { retrieveContext: retrieve, retrieveCourseContext: retrieve },
}));

const a: AIContext = { kind: 'lecture', courseId: 'c', lectureId: 'a' };
const b: AIContext = { ...a, lectureId: 'b' };

beforeEach(() => {
    localStorage.clear();
    identity.mockReturnValue('alice');
    lecture.mockImplementation(async (id) => ({ id, course_id: 'c' }));
    course.mockImplementation(async (id) => ({ id, user_id: 'alice' }));
    retrieve.mockImplementation(async (_query, id) => ({
        formattedContext: 'Lecture text',
        chunks: [{ chunk: { lectureId: id === 'c' ? 'a' : id, chunkText: 'Lecture text', sourceType: 'pdf' } }],
    }));
    stream.mockImplementation(async function* () { yield 'answer'; });
});

describe('AI history isolation', () => {
    it('keeps lecture, course and global transcripts separate across navigation', async () => {
        const hook = renderHook((ctx: AIContext) => useAIHistory(ctx), { initialProps: a });
        await act(() => hook.result.current.send('first question', a));
        for (const ctx of [b, { kind: 'course', courseId: 'c' }, { kind: 'global' }] as AIContext[]) {
            hook.rerender(ctx);
            expect(hook.result.current.msgs).toHaveLength(1);
            await act(() => hook.result.current.send('different question', ctx));
            expect(JSON.stringify(stream.mock.lastCall?.[0])).not.toContain('first question');
        }
        hook.rerender(a);
        expect(hook.result.current.msgs.map(m => m.text)).toContain('first question');
    });

    it('keeps older mixed history visible without sending it to the model', async () => {
        localStorage.setItem('h18-ai-history-v1:alice', JSON.stringify([
            { role: 'user', id: 'old', text: 'legacy lesson content' },
        ]));
        const { result } = renderHook(() => useAIHistory());
        expect(result.current.msgs[0].text).toBe('legacy lesson content');
        await act(() => result.current.send('new question'));
        await act(() => result.current.send('follow up'));
        const prompt = JSON.stringify(stream.mock.lastCall?.[0]);
        expect(prompt).toContain('new question');
        expect(prompt).not.toContain('legacy lesson content');
    });

    it('finishes a delayed reply in the original lecture while another lecture is open', async () => {
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        stream.mockImplementationOnce(async function* () { await gate; yield 'late A'; });
        const hook = renderHook((ctx: AIContext) => useAIHistory(ctx), { initialProps: a });
        let pending!: Promise<void>;
        act(() => { pending = hook.result.current.send('A prompt'); });
        await waitFor(() => expect(stream).toHaveBeenCalledOnce());
        hook.rerender(b);
        await act(() => hook.result.current.send('B prompt'));
        await act(async () => { release(); await pending; });
        expect(hook.result.current.msgs.slice(1).map(m => m.text)).toEqual(['B prompt', 'answer']);
        hook.rerender(a);
        expect(hook.result.current.msgs.slice(1).map(m => m.text)).toEqual(['A prompt', 'late A']);
    });

    it('shares pending work between views and ignores duplicate submits while retrieval waits', async () => {
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        retrieve.mockImplementationOnce(async () => {
            await gate;
            return {
                chunks: [{ chunk: { lectureId: 'a', chunkText: 'lecture', sourceType: 'pdf' } }],
                formattedContext: 'lecture',
            };
        });
        const dock = renderHook(() => useAIHistory(a));
        const page = renderHook(() => useAIHistory(a));
        let first!: Promise<void>;
        act(() => {
            first = dock.result.current.send('original', a);
            void page.result.current.send('duplicate', a);
        });
        expect(page.result.current.streaming).toBe(true);
        expect(page.result.current.msgs.map(m => m.text)).toContain('original');
        await act(async () => { release(); await first; });
        expect(stream).toHaveBeenCalledTimes(1);
        expect(page.result.current.msgs).toEqual(dock.result.current.msgs);
        expect(page.result.current.streaming).toBe(false);
    });

    it('does not resurrect cleared messages after a delayed answer', async () => {
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        stream.mockImplementationOnce(async function* () { await gate; yield 'late answer'; });
        const { result } = renderHook(() => useAIHistory());
        let pending!: Promise<void>;
        act(() => { pending = result.current.send('question'); });
        act(() => result.current.clear());
        await act(async () => { release(); await pending; });
        expect(result.current.msgs).toHaveLength(1);
        expect(result.current.streaming).toBe(false);
    });

    it('does not include an interrupted reply or error text in the next prompt', async () => {
        stream.mockImplementationOnce(async function* () { yield 'partial'; throw new Error('offline'); });
        const { result } = renderHook(() => useAIHistory());
        await act(() => result.current.send('first'));
        expect(result.current.msgs[result.current.msgs.length - 1]?.text).toContain('partial');
        expect(result.current.msgs[result.current.msgs.length - 1]?.text).toContain('offline');
        await act(() => result.current.send('retry'));
        expect(JSON.stringify(stream.mock.lastCall?.[0])).not.toMatch(/offline|partial/);
    });

    it('shows an explicit error for an empty stream', async () => {
        stream.mockImplementationOnce(async function* () { yield ''; });
        const { result } = renderHook(() => useAIHistory());
        await act(() => result.current.send('question'));
        expect(result.current.msgs[result.current.msgs.length - 1]?.text).toContain('沒有回傳');
    });

    it('rejects stale, deleted or foreign lecture contexts before retrieval', async () => {
        const { result } = renderHook(() => useAIHistory(a));
        course.mockResolvedValueOnce({ id: 'c', user_id: 'bob' });
        await act(() => result.current.send('other account', a));
        lecture.mockResolvedValueOnce({ id: 'a', course_id: 'other' });
        await act(() => result.current.send('wrong course', a));
        lecture.mockResolvedValueOnce({ id: 'a', course_id: 'c', is_deleted: true });
        await act(() => result.current.send('trash', a));
        expect(retrieve).not.toHaveBeenCalled();
        expect(stream).not.toHaveBeenCalled();
    });

    it('keeps the last viewed lecture per account', () => {
        storeLastReview({ lectureId: 'a', courseId: 'c' });
        identity.mockReturnValue('bob');
        expect(loadLastReview()).toBeUndefined();
    });
});
