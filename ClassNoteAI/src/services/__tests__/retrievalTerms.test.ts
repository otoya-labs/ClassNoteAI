import { describe, expect, it } from 'vitest';
import { chunkingService } from '../chunkingService';
import { queryEvidence, tokenizePassage } from '../retrievalTerms';

describe('Search evidence and source boundaries', () => {
    it('distinguishes a subject from a shared script or a common question word', () => {
        expect(queryEvidence('資料庫的索引有什麼用途？', '冷資料只保留兩個月。', .69)).toBe(false);
        expect(queryEvidence('紫鳶系統的冷資料要留多久？', '紫鳶系統將冷資料保留一百八十天。')).toBe(true);
        expect(queryEvidence('What is the final exam date?', 'The final project report is due on Monday.', .66)).toBe(false);
        expect(queryEvidence('How do we get there?', 'We use write-ahead logging.')).toBe(false);
    });

    it('preserves identifiers and lexical evidence for both sides of a comparison', () => {
        expect(tokenizePassage('Cedar-27 and Cedar-72')).toEqual(['cedar-27', 'cedar-72']);
        expect(queryEvidence('Cedar-27', 'Cedar-72 tracks join latency.')).toBe(false);
        expect(queryEvidence('Compare primary keys and foreign keys.', 'A primary key identifies a row.')).toBe(true);
        expect(queryEvidence('Compare primary keys and foreign keys.', 'A foreign key links two tables.')).toBe(true);
    });

    it('preserves offsets, short pages, the last words, and unpunctuated spans within the window', () => {
        const input = '[PAGE:1]Hi[PAGE:2]' + 'Unit A. Unit B. '.repeat(20) + '資料'.repeat(300) + ' End.';
        const chunks = chunkingService.chunkText(input, 'lecture', 'pdf', { chunkSize: 128, chunkOverlap: 16 });
        expect(chunks[0]).toMatchObject({ text: 'Hi', pageNumber: 1 });
        expect(chunks[1].text).toContain('Unit A. Unit B.');
        expect(chunks[chunks.length - 1].text).toMatch(/End\.$/);
        expect(new Set(chunks.map(c => c.id)).size).toEqual(chunks.length);
        chunks.forEach((chunk, i) => {
            expect(chunk.text.length).toBeLessThanOrEqual(128);
            expect(input.slice(chunk.position, chunk.position + chunk.text.length)).toEqual(chunk.text);
            if (i > 1) expect(chunk.position).toBeGreaterThan(chunks[i - 1].position);
        });
    });
});
