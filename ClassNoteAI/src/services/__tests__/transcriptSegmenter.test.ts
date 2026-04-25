import { describe, expect, it } from 'vitest';
import {
  findTranscriptBoundary,
  segmentTranscriptForEval,
} from '../streaming/transcriptSegmenter';

describe('findTranscriptBoundary', () => {
  it('does not cut at an incomplete right edge like "you can"', () => {
    const text = [
      'from the first page to the last page we go slowly okay that is because it is a long chapter',
      'so i can add three so that makes twelve okay so basically it is a short list',
      'it is actually a printed table describing the opening hours so that is called schedule',
      'but of course if you only need to use this simple table you can still use a pencil',
    ].join(' ');

    const decision = findTranscriptBoundary(text, 0, 26, false);
    expect(decision).toBeTruthy();
    const segment = text.slice(0, decision!.endIndex);
    expect(segment).not.toMatch(/\byou can$/i);
    expect(segment).not.toMatch(/\bto the$/i);
  });

  it('uses strong punctuation before soft semantic scoring', () => {
    const text = 'We will use a ruler for this drawing. Now we can compare it with free sketching';
    const decision = findTranscriptBoundary(text, 0, 8, false);
    expect(text.slice(0, decision!.endIndex)).toBe('We will use a ruler for this drawing.');
  });

  it('force flushes long unpunctuated text before translator-hostile chunks', () => {
    const text = Array.from({ length: 90 }, (_, i) => `word${i}`).join(' ');
    const decision = findTranscriptBoundary(text, 0, 32, false);
    expect(decision).toBeTruthy();
    const words = text.slice(0, decision!.endIndex).split(/\s+/);
    expect(words.length).toBeGreaterThanOrEqual(28);
    expect(words.length).toBeLessThanOrEqual(68);
  });
});

describe('segmentTranscriptForEval', () => {
  it('keeps evaluated chunks in a translation-friendly range', () => {
    const text = Array.from({ length: 180 }, (_, i) => {
      if (i === 44) return 'okay';
      if (i === 89) return 'now';
      return `word${i}`;
    }).join(' ');

    const segments = segmentTranscriptForEval(text);
    const lengths = segments.map((segment) => segment.split(/\s+/).length);
    expect(Math.max(...lengths)).toBeLessThanOrEqual(68);
    expect(segments.length).toBeGreaterThan(2);
  });
});
