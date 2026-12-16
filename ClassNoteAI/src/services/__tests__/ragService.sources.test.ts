// @vitest-environment node
import { beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { authService } from '../authService';
import { bm25Service } from '../bm25Service';
import { generateLocalEmbeddingsBatch } from '../embeddingService';
import { embeddingStorageService, type EmbeddingRecord } from '../embeddingStorageService';
import { ragService } from '../ragService';
import { remoteOcrService } from '../remoteOcrService';
import { subtitleImportService } from '../subtitleImportService';

// Run the real PDF.js parser in Node with its own in-process worker.
// Vite resolves the packaged browser worker URL only in the application.
vi.mock('pdfjs-dist', async () => ({
    ...await import('pdfjs-dist/legacy/build/pdf.mjs'), GlobalWorkerOptions: {},
}));
vi.mock('../remoteOcrService', () => ({ remoteOcrService: { isAvailable: vi.fn() } }));
vi.mock('../llm', () => ({}));
vi.mock('../translationService', () => ({ translateRough: vi.fn() }));
vi.mock('../authService', () => ({ authService: { getUserIdSegment: vi.fn(() => 'student') } }));
vi.mock('../embeddingService', () => ({
    generateLocalEmbeddingsBatch: vi.fn(async (texts: string[]) => texts.map(t => [t.length, 1])),
}));

const settings = new Map<string, string>();
const lecture = { id: 'lesson', course_id: 'course', duration: 80, pdf_path: 'slides.pdf', is_deleted: false };
let rows: EmbeddingRecord[];
vi.mock('../storageService', () => ({
    storageService: {
        listLectures: async () => [{ ...lecture }],
        getSetting: async (key: string) => settings.get(key) ?? null,
        saveSetting: async (key: string, value: string) => settings.set(key, value),
        getLecture: async () => lecture,
        saveLecture: vi.fn(),
        saveSubtitles: vi.fn(),
    },
}));
vi.mock('../embeddingStorageService', () => ({
    embeddingStorageService: { getEmbeddingsByLecture: vi.fn(), replaceEmbeddingsForLecture: vi.fn() },
}));

// Construct an ASCII PDF with a real cross-reference table, one text stream per page.
function slides(...pages: string[]): ArrayBuffer {
    const objects = [
        '<< /Type /Catalog /Pages 2 0 R >>',
        `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${4 + 2 * i} 0 R`).join(' ')}] >>`,
        '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ];
    for (const text of pages) {
        const stream = `BT /F1 12 Tf 10 20 Td (${text}) Tj ET`;
        objects.push(
            `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 400] /Resources << /Font << /F1 3 0 R >> >> /Contents ${objects.length + 2} 0 R >>`,
            `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
        );
    }
    let pdf = '%PDF-1.4\n';
    const offsets = objects.map((obj, i) => {
        const offset = pdf.length;
        pdf += `${i + 1} 0 obj\n${obj}\nendobj\n`;
        return String(offset).padStart(10, '0') + ' 00000 n \n';
    });
    const start = pdf.length;
    pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join('')}`;
    pdf += `trailer\n<< /Root 1 0 R /Size ${objects.length + 1} >>\nstartxref\n${start}\n%%EOF\n`;
    return new TextEncoder().encode(pdf).buffer;
}

// Load PDF.js and its in-process worker once, outside the first race test's
// five-second budget. Do not seed the index or serialize the two writes.
beforeAll(async () => {
    const { getDocument } = await import('pdfjs-dist');
    const task = getDocument({ data: slides('Parser setup') });
    try {
        expect((await task.promise).numPages).toBe(1);
    } finally {
        await task.destroy();
    }
}, 30_000);

beforeEach(() => {
    settings.clear();
    rows = [];
    lecture.pdf_path = 'slides.pdf';
    lecture.is_deleted = false;
    bm25Service.invalidate(lecture.id);
    vi.mocked(authService.getUserIdSegment).mockReturnValue('student');
    vi.mocked(embeddingStorageService.getEmbeddingsByLecture).mockImplementation(async () => rows);
    vi.mocked(embeddingStorageService.replaceEmbeddingsForLecture).mockImplementation(async (_, chunks, vectors) => {
        expect(vectors.length).toBe(chunks.length);
        rows = chunks.map((chunk, i) => ({
            ...chunk, chunkText: chunk.text, createdAt: '2026-12-14', embedding: vectors[i],
        }));
    });
});

it('indexes two local PDF pages during recording and keeps them when the stop transcript arrives concurrently', async () => {
    const bytes = slides('Primary key', 'Foreign key');
    const attachment = ragService.indexAttachedPdf('lesson', 'slides.pdf', bytes);
    const stop = ragService.indexLecture('lesson', null, 'Use a unique identifier.');
    expect(await Promise.all([attachment, stop])).toEqual([
        { success: true, chunksCount: 2 }, { success: true, chunksCount: 1 },
    ]);
    expect(bytes.byteLength).toBeGreaterThan(0);
    expect(remoteOcrService.isAvailable).not.toHaveBeenCalled();
    expect(rows.map(r => [r.chunkText, r.pageNumber, r.embedding])).toEqual([
        ['Use a unique identifier.', undefined, [24, 1]],
        ['Primary key', 1, [11, 1]],
        ['Foreign key', 2, [11, 1]],
    ]);
    expect((await bm25Service.search('lesson', 'Foreign key'))[0].chunk.pageNumber).toBe(2);
    expect(generateLocalEmbeddingsBatch).toHaveBeenCalledTimes(2);
});

it('replaces only the changed source, invalidating stale keywords and the OCR cache', async () => {
    await ragService.indexLectureFromPages('lesson', [{ pageNumber: 3, text: 'Obsolete diagram' }], 'First transcript');
    expect(await bm25Service.search('lesson', 'obsolete')).toHaveLength(1);
    settings.set('lecture_content_hash_lesson', 'previous-hash');
    await ragService.indexAttachedPdf('lesson', 'slides.pdf', slides('Btree'));
    expect(await bm25Service.search('lesson', 'obsolete')).toHaveLength(0);
    expect(rows.map(r => r.chunkText)).toEqual(['Btree', 'First transcript']);
    expect(settings.get('lecture_content_hash_lesson')).toBe('');
    await subtitleImportService.importPasted('lesson', 'Corrected transcript', { language: 'en', translateToChinese: false });
    expect(rows.map(r => r.chunkText)).toEqual(['Corrected transcript', 'Btree']);
    lecture.pdf_path = '';
    await ragService.indexLecture('lesson', null, 'New transcript');
    expect(rows.map(r => r.chunkText)).toEqual(['New transcript']);
    await ragService.indexLecture('lesson', null, '');
    expect(rows).toEqual([]);
});

it('backfills a restored PDF once and removes obsolete page hits for an image-only replacement', async () => {
    await ragService.indexLecture('lesson', null, 'Class discussion');
    await ragService.indexAttachedPdf('lesson', 'slides.pdf', slides('Discussion notes'), true);
    await ragService.indexAttachedPdf('lesson', 'slides.pdf', slides('Discussion notes'), true);
    expect(generateLocalEmbeddingsBatch).toHaveBeenCalledTimes(2);
    lecture.pdf_path = 'image.pdf';
    const result = await ragService.indexAttachedPdf('lesson', 'image.pdf', slides(''));
    expect(result.success).toBe(false);
    expect(rows.map(r => r.chunkText)).toEqual(['Class discussion']);
});

it('rejects inaccessible lectures, detached files and a user switch during embedding', async () => {
    lecture.is_deleted = true;
    expect((await ragService.indexLecture('lesson', null, 'Deleted')).success).toBe(false);
    lecture.is_deleted = false;
    expect((await ragService.indexLecture('foreign', null, 'Foreign')).success).toBe(false);
    expect((await ragService.indexAttachedPdf('lesson', 'wrong.pdf', slides('Stale'))).success).toBe(false);
    expect(generateLocalEmbeddingsBatch).not.toHaveBeenCalled();
    vi.mocked(generateLocalEmbeddingsBatch).mockImplementationOnce(async () => {
        vi.mocked(authService.getUserIdSegment).mockReturnValue('other');
        return [[1, 0]];
    });
    expect((await ragService.indexLecture('lesson', null, 'Switched')).success).toBe(false);
    expect(embeddingStorageService.getEmbeddingsByLecture).not.toHaveBeenCalled();
    expect(embeddingStorageService.replaceEmbeddingsForLecture).not.toHaveBeenCalled();
    expect(settings.size).toBe(0);
});

it('retains the last working index on a failed transcript update and allows retry', async () => {
    await ragService.indexLecture('lesson', 'Lecture handout', 'Previous');
    vi.mocked(generateLocalEmbeddingsBatch).mockRejectedValueOnce(new Error('model unavailable'));
    expect((await ragService.indexLecture('lesson', null, 'New')).success).toBe(false);
    expect(rows.map(r => r.chunkText)).toEqual(['Lecture handout', 'Previous']);
    await ragService.indexLecture('lesson', null, 'New');
    expect(rows.map(r => r.chunkText)).toEqual(['New', 'Lecture handout']);
});

it('never reuses citations from a different PDF if the new file cannot be embedded', async () => {
    await ragService.indexLecture('lesson', 'Previous handout', 'Class discussion');
    lecture.pdf_path = 'correction.pdf';
    vi.mocked(generateLocalEmbeddingsBatch).mockRejectedValueOnce(new Error('model unavailable'));
    expect((await ragService.indexAttachedPdf('lesson', lecture.pdf_path, slides('Correction'))).success).toBe(false);
    expect(rows.map(r => r.chunkText)).toEqual(['Class discussion']);
    await ragService.indexAttachedPdf('lesson', lecture.pdf_path, slides('Correction'), true);
    expect(rows.map(r => r.chunkText)).toEqual(['Correction', 'Class discussion']);
    expect([...settings.values()].join()).not.toContain('correction.pdf');
});
