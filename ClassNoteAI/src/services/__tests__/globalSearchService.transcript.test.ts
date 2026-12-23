/**
 * globalSearchService — transcript search.
 *
 * ⌘K used to index only course / lecture titles, keywords and user notes,
 * so searching for something the lecturer said returned "找不到". Lecture
 * rows now also index their subtitles (original + translation) and carry
 * the matching sentence back as `snippet` / `snippetTime`.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Course, Lecture, Subtitle } from '../../types';

const listCourses = vi.fn();
const listLectures = vi.fn();
const getSubtitles = vi.fn();
vi.mock('../storageService', () => ({
    storageService: {
        listCourses: () => listCourses(),
        listLectures: () => listLectures(),
        getSubtitles: (id: string) => getSubtitles(id),
    },
}));

import { globalSearchService } from '../globalSearchService';

const course: Course = {
    id: 'c1',
    user_id: 'u',
    title: 'Intro Course',
    keywords: '',
    is_deleted: false,
    created_at: '2025-01-01T00:00:00Z',
    updated_at: '2025-01-01T00:00:00Z',
};

const lecture = (id: string): Lecture => ({
    id,
    course_id: 'c1',
    title: `Lecture ${id}`,
    date: '2025-01-01T00:00:00Z',
    duration: 600,
    status: 'completed',
    is_deleted: false,
    created_at: '2025-01-01T00:00:00Z',
    updated_at: '2025-01-01T00:00:00Z',
});

const sub = (lectureId: string, timestamp: number, en: string, zh?: string): Subtitle => ({
    id: `${lectureId}-${timestamp}`,
    lecture_id: lectureId,
    timestamp,
    text_en: en,
    text_zh: zh,
    type: 'rough',
    created_at: '2025-01-01T00:00:00Z',
});

beforeEach(() => {
    listCourses.mockReset().mockResolvedValue([course]);
    listLectures.mockReset().mockResolvedValue([lecture('a'), lecture('b')]);
    getSubtitles.mockReset().mockImplementation(async (id: string) =>
        id === 'a'
            ? [
                  sub('a', 3, 'Today we talk about gradient descent.', '今天我們要討論梯度下降。'),
                  sub('a', 97, 'Next week we will cover momentum.', '下週我們會討論動量。'),
              ]
            : [],
    );
    globalSearchService.invalidate();
});

describe('globalSearchService transcript search', () => {
    it('finds a lecture by a word that only appears in its transcript', async () => {
        const hits = await globalSearchService.search('momentum');
        expect(hits.map((h) => h.lectureId)).toEqual(['a']);
        expect(hits[0].snippet).toContain('momentum');
        expect(hits[0].snippetTime).toBe(97);
    });

    it('finds a lecture by a Chinese phrase in the translation', async () => {
        const hits = await globalSearchService.search('梯度下降');
        expect(hits.map((h) => h.lectureId)).toEqual(['a']);
        expect(hits[0].snippet).toContain('梯度下降');
        expect(hits[0].snippetTime).toBe(3);
    });

    it('leaves snippet empty when the match came from the title, not the transcript', async () => {
        const hits = await globalSearchService.search('Lecture b');
        const b = hits.find((h) => h.lectureId === 'b');
        expect(b).toBeDefined();
        expect(b?.snippet).toBeUndefined();
    });

    it('still builds when a subtitle read fails', async () => {
        getSubtitles.mockRejectedValue(new Error('db locked'));
        const hits = await globalSearchService.search('Lecture');
        expect(hits.length).toBe(2);
    });
});

describe('globalSearchService course-name matches', () => {
    it('lists the course, not every lecture in it, when only the course name matches', async () => {
        const hits = await globalSearchService.search('Intro');
        expect(hits.map((h) => h.id)).toEqual(['course:c1']);
    });
});
