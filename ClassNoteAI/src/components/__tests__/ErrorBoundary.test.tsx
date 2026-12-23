import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import ErrorBoundary from '../ErrorBoundary';

it('shows the error instead of a blank window, and 重試 recovers once the cause is gone', () => {
    const silence = vi.spyOn(console, 'error').mockImplementation(() => {});
    let broken = true;
    const Page = () => {
        if (broken) throw new Error('boom');
        return <p>課程頁</p>;
    };
    render(<ErrorBoundary><Page /></ErrorBoundary>);
    screen.getByText('出了點問題');
    screen.getByText('boom');
    broken = false;
    fireEvent.click(screen.getByRole('button', { name: /重試/ }));
    expect(screen.getByText('課程頁')).toBeInTheDocument();
    silence.mockRestore();
});
