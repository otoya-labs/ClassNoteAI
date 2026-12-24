import { describe, expect, it } from 'vitest';
import { captionAtMark } from '../examMarksStore';

const subs = [{ id: 'c', timestamp: 50 }, { id: 'a', timestamp: 0 }, { id: 'b', timestamp: 20 }];
const mark = (elapsedSec: number, text = '') => ({ elapsedSec, text, markedAtMs: 1 });

describe('captionAtMark', () => {
    it('finds the caption spoken at the mark, regardless of order', () => {
        expect(captionAtMark(mark(57), subs)?.id).toBe('c');
        expect(captionAtMark(mark(49), subs)?.id).toBe('b');
    });
    it('keeps the text saved with the mark', () => {
        expect(captionAtMark(mark(57, 'saved'), subs)).toBeUndefined();
    });
    it('does not borrow a caption from long before the mark, or one after it', () => {
        expect(captionAtMark(mark(90), subs)).toBeUndefined();
        expect(captionAtMark(mark(5), [{ timestamp: 10 }])).toBeUndefined();
    });
});
