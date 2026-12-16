import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import H18AudioPlayer from '../H18AudioPlayer';

it('waits for actual media playback before announcing playback', () => {
    const { container } = render(<H18AudioPlayer src="lecture.wav" lectureTitle="Keys" onClose={vi.fn()} />);
    const audio = container.querySelector('audio')!;
    expect(screen.queryByText('播放中')).toBeNull();
    fireEvent.playing(audio);
    expect(screen.getByText('播放中')).toBeVisible();
    fireEvent.waiting(audio);
    expect(screen.getByText('緩衝中')).toBeVisible();
    expect(screen.getByRole('button', { name: '暫停' })).toBeEnabled();
    fireEvent.pause(audio);
    expect(screen.queryByText('播放中')).toBeNull();
    fireEvent.playing(audio);
    fireEvent.ended(audio);
    expect(screen.queryByText('播放中')).toBeNull();
});

it('keeps play enabled for retry after a rejected playback request', async () => {
    const { container } = render(<H18AudioPlayer src="lecture.wav" lectureTitle="Keys" onClose={vi.fn()} />);
    const audio = container.querySelector('audio')!;
    const play = vi.spyOn(audio, 'play').mockRejectedValueOnce(new Error('blocked')).mockResolvedValueOnce();
    const retry = screen.getByRole('button', { name: '播放' });
    fireEvent.click(retry);
    expect(await screen.findByText('播放失敗')).toBeVisible();
    expect(retry).toBeEnabled();
    fireEvent.click(retry);
    expect(play).toHaveBeenCalledTimes(2);
    fireEvent.playing(audio);
    expect(screen.getByText('播放中')).toBeVisible();
    expect(screen.queryByText('播放失敗')).toBeNull();
});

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
