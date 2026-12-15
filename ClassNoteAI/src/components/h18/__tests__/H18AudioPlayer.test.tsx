import { render } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import H18AudioPlayer from '../H18AudioPlayer';

it('lets the student replay the same mark without rewinding on ordinary renders', () => {
    const props = { src: 'lecture.wav', lectureTitle: 'Keys', onClose: vi.fn() };
    const mark = { seconds: 9.26 };
    const { container, rerender } = render(<H18AudioPlayer {...props} seekTo={mark} />);
    const audio = container.querySelector('audio')!;
    expect(audio.currentTime).toBe(9.26);
    audio.currentTime = 18;
    rerender(<H18AudioPlayer {...props} seekTo={mark} />);
    expect(audio.currentTime).toBe(18);
    rerender(<H18AudioPlayer {...props} seekTo={{ seconds: 9.26 }} />);
    expect(audio.currentTime).toBe(9.26);
});
