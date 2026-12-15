/**
 * WindowControls · v0.7.0 H18
 *
 * macOS-style traffic lights，紅黃綠三鈕。
 *
 * 行為測試：
 *   - 三鈕渲染 (label: 關閉 / 最小化 / 最大化)
 *   - props 覆寫的 onClose/onMinimize/onMaximize 被呼叫
 *   - 預設情況下呼叫 Tauri webviewWindow API (close/minimize/toggleMaximize)
 *   - 鍵盤焦點 / aria-label 正確
 *
 * 不測：hover 顯示 glyph (jsdom 無 hover 樣式)、實際視窗動作。
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, cleanup, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const closeMock = vi.fn(() => Promise.resolve());
const minimizeMock = vi.fn(() => Promise.resolve());
const toggleMaximizeMock = vi.fn(() => Promise.resolve());
const isMaximized = vi.fn(async () => false);
const unlisten = vi.fn();
const onResized = vi.fn(async (_callback: () => Promise<void>) => unlisten);

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({
    close: closeMock,
    minimize: minimizeMock,
    toggleMaximize: toggleMaximizeMock,
    isMaximized,
    onResized,
  }),
}));

vi.mock('../TaskIndicator', () => ({ default: () => <button>背景工作</button> }));

import WindowControls from '../WindowControls';
import H18TopBar from '../h18/H18TopBar';

beforeEach(() => {
  closeMock.mockClear();
  minimizeMock.mockClear();
  toggleMaximizeMock.mockClear();
  isMaximized.mockClear();
  onResized.mockClear();
  unlisten.mockClear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('WindowControls · macOS', () => {
  beforeEach(() => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
  });

  it('renders three traffic-light buttons with aria-labels', () => {
    render(<WindowControls />);
    expect(screen.getByRole('button', { name: '關閉視窗' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '最小化' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '最大化' })).toBeInTheDocument();
  });

  it('orders buttons close/min/max (left to right)', () => {
    const { container } = render(<WindowControls />);
    const buttons = container.querySelectorAll('button');
    expect(buttons).toHaveLength(3);
    expect(buttons[0]).toHaveAccessibleName('關閉視窗');
    expect(buttons[1]).toHaveAccessibleName('最小化');
    expect(buttons[2]).toHaveAccessibleName('最大化');
  });
});

describe('WindowControls · prop callbacks', () => {
  it('calls onClose when close button clicked', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<WindowControls onClose={onClose} />);
    await user.click(screen.getByRole('button', { name: '關閉視窗' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    // when prop callback supplied, Tauri default is bypassed
    expect(closeMock).not.toHaveBeenCalled();
  });

  it('calls onMinimize when minimize button clicked', async () => {
    const user = userEvent.setup();
    const onMinimize = vi.fn();
    render(<WindowControls onMinimize={onMinimize} />);
    await user.click(screen.getByRole('button', { name: '最小化' }));
    expect(onMinimize).toHaveBeenCalledTimes(1);
    expect(minimizeMock).not.toHaveBeenCalled();
  });

  it('calls onMaximize when maximize button clicked', async () => {
    const user = userEvent.setup();
    const onMaximize = vi.fn();
    render(<WindowControls onMaximize={onMaximize} />);
    await user.click(screen.getByRole('button', { name: '最大化' }));
    expect(onMaximize).toHaveBeenCalledTimes(1);
    expect(toggleMaximizeMock).not.toHaveBeenCalled();
  });
});

describe('H18TopBar · platform window controls', () => {
  const props = { effectiveTheme: 'light' as const, onToggleTheme: vi.fn(), onOpenSearch: vi.fn() };

  it('puts Windows controls after the app actions and preserves the recording-safe close handler', async () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32');
    const user = userEvent.setup();
    const onRequestClose = vi.fn();
    const { rerender } = render(<H18TopBar {...props} onRequestClose={onRequestClose} />);
    expect(screen.getAllByRole('button').slice(-4)).toEqual([
      screen.getByText('背景工作'), screen.getByTitle('最小化'), screen.getByTitle('最大化'), screen.getByTitle('關閉視窗'),
    ]);
    await user.click(screen.getByTitle('最小化'));
    await user.click(screen.getByTitle('最大化'));
    await user.click(screen.getByTitle('關閉視窗'));
    expect(minimizeMock).toHaveBeenCalledOnce();
    expect(toggleMaximizeMock).toHaveBeenCalledOnce();
    expect(onRequestClose).toHaveBeenCalledOnce();
    expect(closeMock).not.toHaveBeenCalled();
    rerender(<H18TopBar {...props} showWindowControls={false} />);
    expect(screen.queryByTitle('關閉視窗')).toBeNull();
    expect(unlisten).toHaveBeenCalledOnce();
  });

  it('renders Restore initially for a maximized window and tracks changes from the OS', async () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32');
    isMaximized.mockResolvedValueOnce(true);
    const user = userEvent.setup();
    render(<WindowControls />);
    const restore = await screen.findByRole('button', { name: '還原' });
    expect(restore).toHaveAttribute('title', '還原');
    expect(restore.querySelector('path')).not.toBeNull();
    await user.click(restore);
    expect(toggleMaximizeMock).toHaveBeenCalledOnce();
    await act(onResized.mock.calls[0][0]);
    expect(screen.getByTitle('最大化').querySelector('rect')).not.toBeNull();
    expect(onResized).toHaveBeenCalledOnce();
  });

  it('releases a listener even if native registration resolves after unmount', async () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32');
    let complete!: (value: typeof unlisten) => void;
    onResized.mockReturnValueOnce(new Promise(resolve => { complete = resolve; }));
    const { unmount } = render(<WindowControls />);
    unmount();
    complete(unlisten);
    await waitFor(() => expect(unlisten).toHaveBeenCalledOnce());
  });

  it('keeps Windows controls usable if state queries or event registration fail', async () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32');
    isMaximized.mockRejectedValueOnce(new Error('window unavailable'));
    onResized.mockRejectedValueOnce(new Error('event listener unavailable'));
    const user = userEvent.setup();
    render(<WindowControls />);
    await user.click(screen.getByTitle('最大化'));
    expect(toggleMaximizeMock).toHaveBeenCalledOnce();
  });

  it.each(['MacIntel', 'Linux x86_64'])('keeps the existing controls on the left for %s', platform => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue(platform);
    render(<H18TopBar {...props} />);
    expect(screen.getAllByRole('button').slice(0, 3)).toEqual([
      screen.getByTitle('關閉視窗'), screen.getByTitle('最小化'), screen.getByTitle('最大化'),
    ]);
    expect(onResized).not.toHaveBeenCalled();
  });
});

describe('WindowControls · default Tauri behavior', () => {
  it('calls window.close() when no onClose prop supplied', async () => {
    const user = userEvent.setup();
    render(<WindowControls />);
    await user.click(screen.getByRole('button', { name: '關閉視窗' }));
    expect(closeMock).toHaveBeenCalledTimes(1);
  });

  it('calls webviewWindow.minimize() when no onMinimize prop supplied', async () => {
    const user = userEvent.setup();
    render(<WindowControls />);
    await user.click(screen.getByRole('button', { name: '最小化' }));
    expect(minimizeMock).toHaveBeenCalledTimes(1);
  });

  it('calls webviewWindow.toggleMaximize() when no onMaximize prop supplied', async () => {
    const user = userEvent.setup();
    render(<WindowControls />);
    await user.click(screen.getByRole('button', { name: '最大化' }));
    expect(toggleMaximizeMock).toHaveBeenCalledTimes(1);
  });

  it('swallows Tauri errors (no unhandled rejection)', async () => {
    const user = userEvent.setup();
    closeMock.mockImplementationOnce(() => Promise.reject(new Error('fail')));
    render(<WindowControls />);
    await user.click(screen.getByRole('button', { name: '關閉視窗' }));
    // microtask flush
    await new Promise((r) => setTimeout(r, 0));
    // No assertion needed — if rejection unhandled, test runner would flag.
    expect(closeMock).toHaveBeenCalledTimes(1);
  });
});
