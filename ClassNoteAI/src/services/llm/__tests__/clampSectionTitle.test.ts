import { describe, expect, it } from 'vitest';
import { clampSectionTitle } from '../tasks';

describe('clampSectionTitle', () => {
  it('keeps ordinary English chapter titles whole', () => {
    expect(clampSectionTitle('Introduction to Gradient Descent')).toBe('Introduction to Gradient Descent');
    expect(clampSectionTitle('Batch Gradient Descent vs Stochastic Gradient Descent')).toBe(
      'Batch Gradient Descent vs Stochastic Gradient Descent',
    );
  });

  it('cuts an over-long title at a word boundary and marks it', () => {
    const out = clampSectionTitle(
      'A very long chapter title that keeps going well past what a table of contents can sensibly show',
    );
    expect(out.endsWith('…')).toBe(true);
    expect(out.length).toBeLessThanOrEqual(61);
    expect(out).toBe('A very long chapter title that keeps going well past what a…');
  });

  it('cuts text without spaces at the limit', () => {
    const out = clampSectionTitle('梯'.repeat(80));
    expect(out).toBe(`${'梯'.repeat(60)}…`);
  });

  it('collapses whitespace', () => {
    expect(clampSectionTitle('  Learning   rate \n basics ')).toBe('Learning rate basics');
  });
});
