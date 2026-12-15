import { beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { fetch as http } from '@tauri-apps/plugin-http';
import { setMockInvokeResult } from '../../test/setup';
import { authService } from '../authService';
import { bm25Service } from '../bm25Service';
import { embeddingStorageService } from '../embeddingStorageService';
import { keyStore } from '../llm/keyStore';
import { setDefaultProvider } from '../llm/defaultProvider';
import { DEFAULT_LOCAL_ENDPOINT, LOCAL_PROVIDER_ID, saveLocalConnection } from '../llm/providers/local-openai';
import { ragService } from '../ragService';

vi.mock('../embeddingService', () => ({
    embeddingService: { ensureLoaded: vi.fn().mockResolvedValue(undefined) },
    generateLocalEmbeddingsBatch: async (texts: string[]) => texts.map(() => [1, 0]),
}));

const lectures = [
    { id: 'one', course_id: 'db', title: 'Keys' },
    { id: 'two', course_id: 'db', title: 'Join' },
    { id: 'other', course_id: 'physics', title: 'Optics' },
    { id: 'trash', course_id: 'db', title: 'Old module', is_deleted: true },
];

function hit(lecture_id: string, id: string, chunk_text: string, similarity: number, page_number?: number) {
    return {
        id, lecture_id, chunk_text, similarity, embedding: [1, 0],
        source_type: page_number ? 'pdf' : 'transcript',
        position: 0, page_number: page_number ?? null, created_at: '2026-12-15T12:00:00Z',
    };
}

function completion(content: string) {
    return Response.json({ choices: [{ message: { content }, finish_reason: 'stop' }] });
}

const local = { endpoint: DEFAULT_LOCAL_ENDPOINT, model: 'fixture' };
const definition = hit('one', 'key-1', 'A primary key uniquely identifies each record.', .85, 2);
const unrelated = hit('other', 'light', 'Unrelated optics data', .99, 8);
const weak = hit('one', 'weak', 'The weather is cold today.', .12);
const deleted = hit('trash', 'deleted', 'Discarded course data', .99);
const second = hit('two', 'join-2', 'Join the tables on a matching foreign key.', .88);

beforeEach(async () => {
    await authService.setCurrentUser('test-owner');
    for (const lecture of lectures) bm25Service.invalidate(lecture.id);
    setMockInvokeResult('list_lectures', lectures);
    setMockInvokeResult('get_embeddings_by_lecture', []);
    setMockInvokeResult('semantic_search_lecture', []);
    setMockInvokeResult('semantic_search_course', []);
    saveLocalConnection(local);
    setDefaultProvider(LOCAL_PROVIDER_ID);
    vi.mocked(http).mockReset();
});

it('retains only relevant chunks from the selected lecture and never creates a source from stopwords', async () => {
    setMockInvokeResult('semantic_search_lecture', [unrelated, weak, second, definition]);
    setMockInvokeResult('get_embeddings_by_lecture', [weak, unrelated]);
    const context = await ragService.retrieveContext('What is the primary key?', 'one');
    expect(context.chunks.map(h => h.chunk.id)).toEqual(['key-1']);
    expect(context.formattedContext).toContain('Keys · 講義 (第2頁)');
    expect(context.formattedContext).not.toMatch(/weather|Optics|foreign/);
    expect(http).not.toHaveBeenCalled();
});

it('does not expose a deleted lecture through a still-populated full-text or pinned-page index', async () => {
    setMockInvokeResult('get_embeddings_by_lecture', [{ ...deleted, page_number: 3, source_type: 'pdf' }]);
    const context = await ragService.retrieveContext('Discarded course data', 'trash', 4, 3);
    expect(context).toEqual({ chunks: [], formattedContext: '' });
    expect(invoke).not.toHaveBeenCalledWith('get_embeddings_by_lecture', expect.anything());
});

it('expands a course query once, labels lectures and rejects unrelated, trashed and weak hits', async () => {
    vi.mocked(http).mockResolvedValueOnce(completion('What is a primary key?'));
    setMockInvokeResult('semantic_search_course', [unrelated, weak, deleted, definition, second]);
    const context = await ragService.retrieveCourseContext('什麼是主鍵？', 'db');
    expect(context.chunks.map(h => h.chunk.lectureId)).toEqual(['one', 'two']);
    expect(context.formattedContext).toContain('Keys · 講義 (第2頁)');
    expect(context.formattedContext).toContain('Join · 逐字稿');
    expect(context.formattedContext).not.toMatch(/weather|Optics|Discarded/);
    const requests = vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'semantic_search_course');
    expect(requests.map(([, args]) => (args as { query: string }).query)).toEqual(['什麼是主鍵？', 'What is a primary key?']);
    expect(http).toHaveBeenCalledTimes(1);
});

it('uses a keyword hit when embeddings fail and the original question when translation is offline', async () => {
    vi.mocked(http).mockRejectedValueOnce(new Error('offline'));
    setMockInvokeResult('semantic_search_lecture', new Error('embedding unavailable'));
    setMockInvokeResult('get_embeddings_by_lecture', [definition, unrelated]);
    const context = await ragService.retrieveContext('primary key 是什麼？', 'one');
    expect(context.chunks.map(h => h.chunk.id)).toEqual(['key-1']);
    expect(vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'semantic_search_lecture')).toHaveLength(1);
    setMockInvokeResult('semantic_search_course', new Error('embedding unavailable'));
    const course = await ragService.retrieveCourseContext('primary key', 'db');
    expect(course.chunks.map(h => h.chunk.lectureId)).toEqual(['one']);
});

it('finds a specific code even when a different lecture has a stronger dense hit', async () => {
    const exact = hit('one', 'real', 'Cedar-27 received a tuition waiver.', .48);
    setMockInvokeResult('semantic_search_course', [second]);
    setMockInvokeResult('get_embeddings_by_lecture', [exact, unrelated]);
    const res = await ragService.retrieveCourseContext('Cedar-27', 'db');
    expect(res.chunks.map(h => h.chunk.id)).toContain('real');
    expect(vi.mocked(invoke).mock.calls).toContainEqual(['get_embeddings_by_lecture', {
        lectureId: 'one', includeVectors: false, userId: 'test-owner',
    }]);
});

it('does not promote an unrelated Chinese page just because the question is Chinese', async () => {
    vi.mocked(http).mockResolvedValueOnce(completion('What is a primary key?'));
    const noise = hit('two', 'zh', '水平分片的路由條件。', .71, 3);
    setMockInvokeResult('semantic_search_course', [noise, definition]);
    const result = await ragService.retrieveCourseContext('什麼是主鍵？', 'db');
    expect(result.chunks[0].chunk.id).toBe('key-1');
});

it('preserves short slide text and page numbers and refreshes BM25 after replacement', async () => {
    setMockInvokeResult('get_embeddings_by_lecture', [weak]);
    expect((await ragService.retrieveContext('weather', 'one')).chunks).toHaveLength(1);
    const pages = [{ pageNumber: 1, text: 'Overview' }, { pageNumber: 2, text: definition.chunk_text }];
    expect(await ragService.indexLectureFromPages('one', pages, 'Question time.')).toEqual({ chunksCount: 3, success: true });
    const write = vi.mocked(invoke).mock.calls.find(([cmd]) => cmd === 'replace_embeddings_for_lecture')!;
    const rows = (write[1] as { inputs: typeof definition[] }).inputs;
    expect(rows.map(row => row.page_number)).toEqual([1, 2, null]);
    expect(new Set(rows.map(row => row.id)).size).toBe(3);
    setMockInvokeResult('get_embeddings_by_lecture', rows);
    expect((await ragService.retrieveContext('weather', 'one')).chunks).toHaveLength(0);
    expect((await ragService.retrieveContext('overview', 'one', 1, 2)).chunks[0].chunk.pageNumber).toBe(2);
});

it('does not mix scopes when the account changes during search', async () => {
    const search = vi.spyOn(embeddingStorageService, 'semanticSearch').mockImplementationOnce(async () => {
        await authService.setCurrentUser('different-owner');
        return [];
    });
    setMockInvokeResult('get_embeddings_by_lecture', [definition]);
    try {
        expect((await ragService.retrieveContext('primary key', 'one')).chunks).toHaveLength(0);
    } finally {
        search.mockRestore();
    }
});

it('sends transcript-only grounding without invented page examples, with the original question', async () => {
    setMockInvokeResult('semantic_search_lecture', [second]);
    vi.mocked(http).mockResolvedValueOnce(completion('What is a join?')).mockResolvedValueOnce(completion('使用外鍵。'));
    const answer = await ragService.chat('怎麼連接資料表？', 'two');
    expect(answer.sources.map(h => h.chunk.id)).toEqual(['join-2']);
    const body = JSON.parse(vi.mocked(http).mock.calls[1][1]!.body as string);
    expect(body.messages[0].content).toContain('Join · 逐字稿');
    expect(body.messages[0].content).not.toContain('[[頁碼:');
    expect(body.messages[1].content).toBe('怎麼連接資料表？');
});

it('does not claim lecture evidence when streaming without an index', async () => {
    vi.mocked(http).mockResolvedValueOnce(new Response(
        'data: {"choices":[{"delta":{"content":"No evidence."}}]}\n\ndata: [DONE]\n\n',
    ));
    const events = [];
    for await (const event of ragService.chatStream('Which exam date?', 'one')) events.push(event);
    expect(events).toEqual([{ type: 'sources', sources: [] }, { type: 'delta', delta: 'No evidence.' }, { type: 'done' }]);
    const body = JSON.parse(vi.mocked(http).mock.calls[0][1]!.body as string);
    expect(body.messages[0].content).toContain('勿推測課堂內容');
});

it('does not cite examples as evidence for an exam date when no embeddings are available', async () => {
    setMockInvokeResult('get_embeddings_by_lecture', [
        hit('one', 'homework', 'Homework: write three examples of invalid rows.', 0),
        hit('one', 'slide', 'The example value is K-43.', 0, 2),
    ]);
    const context = await ragService.retrieveContext('What is the final exam date in the 2026 grading policy?', 'one');
    expect(context).toEqual({ chunks: [], formattedContext: '' });
});

it('does not switch from a selected offline local provider to an available cloud service', async () => {
    keyStore.set('github-models', 'pat', 'fake-fixture-only');
    vi.mocked(http).mockRejectedValueOnce(new Error('offline'));
    await expect(ragService.chat('Which exam date?', 'one')).rejects.toMatchObject({
        kind: 'network', providerId: LOCAL_PROVIDER_ID, cause: expect.objectContaining({ message: 'offline' }),
    });
    expect(vi.mocked(http).mock.calls.map(([url]) => url)).toEqual([local.endpoint + '/chat/completions']);
});

it('surfaces an empty provider stream instead of marking a blank reply done', async () => {
    vi.mocked(http).mockResolvedValueOnce(new Response('data: [DONE]\n\n'));
    const answer = ragService.chatStream('Which exam date?', 'one');
    await answer.next(); // sources
    await expect(answer.next()).rejects.toMatchObject({ kind: 'provider' });
    vi.mocked(http).mockResolvedValueOnce(completion(' '));
    await expect(ragService.chat('Which exam date?', 'one')).rejects.toMatchObject({ kind: 'provider' });
});
