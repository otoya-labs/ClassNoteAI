import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import FloatingNotesPanel from '../FloatingNotesPanel';
import { loadUserNotes, saveUserNotes } from '../userNotesStore';

beforeEach(() => {
    vi.useFakeTimers();
    saveUserNotes('first', 'original');
    saveUserNotes('second', 'other notes');
});

afterEach(() => {
    vi.useRealTimers();
    saveUserNotes('first', '');
    saveUserNotes('second', '');
});

describe('FloatingNotesPanel', () => {
    it.each([0, 600])('retains the last edit when closed after %i ms', delay => {
        const { unmount } = render(<FloatingNotesPanel lectureId="first" onClose={vi.fn()} />);
        fireEvent.change(screen.getByRole('textbox'), { target: { value: 'new notes' } });
        act(() => { vi.advanceTimersByTime(delay); });
        if (delay) expect(loadUserNotes('first')).toBe('new notes');
        unmount();
        expect(loadUserNotes('first')).toBe('new notes');
    });

    it('saves a pending deletion to the correct lecture when switching', () => {
        const { rerender, unmount } = render(<FloatingNotesPanel lectureId="first" onClose={vi.fn()} />);
        fireEvent.change(screen.getByRole('textbox'), { target: { value: '' } });
        rerender(<FloatingNotesPanel lectureId="second" onClose={vi.fn()} />);
        expect(loadUserNotes('first')).toBe('');
        expect(screen.getByRole('textbox')).toHaveValue('other notes');
        fireEvent.change(screen.getByRole('textbox'), { target: { value: 'second lecture' } });
        unmount();
        expect(loadUserNotes('second')).toBe('second lecture');
        expect(loadUserNotes('first')).toBe('');
    });
});
