import { describe, expect, it } from 'vitest';
import { defaultLectureTitle } from '../lectureTitle';

describe('defaultLectureTitle', () => {
    it('numbers the lecture and adds a zero-padded date', () => {
        expect(defaultLectureTitle(1, new Date(2026, 11, 23, 9, 0))).toBe('第 1 堂 · 12/23');
        expect(defaultLectureTitle(12, new Date(2027, 0, 5, 14, 0))).toBe('第 12 堂 · 01/05');
    });
});
