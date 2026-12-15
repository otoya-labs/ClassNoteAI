/**
 * H18 WindowControls · v0.7.0
 *
 * Windows uses right-aligned caption buttons. Other platforms retain
 * the existing left-aligned traffic lights. Both share the close handler.
 */

import { useEffect, useState } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { getPlatform } from '../utils/platform';
import s from './WindowControls.module.css';

export interface WindowControlsProps {
  onClose?: () => void;
  onMinimize?: () => void;
  onMaximize?: () => void;
}

const callTauri = (method: 'close' | 'minimize' | 'toggleMaximize') => {
  try {
    const win = getCurrentWindow();
    void win[method]().catch(() => {});
  } catch {
    // Window controls are rendered in browser-backed tests too; keep them non-fatal.
  }
};

// The main window has no native frame, even before the app shell mounts.
export function FirstRunTitleBar() {
  return (
    <div className={s.firstRun} data-tauri-drag-region>
      <WindowControls />
    </div>
  );
}

function WindowsControls({ onClose, onMinimize, onMaximize }: Required<WindowControlsProps>) {
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    let latest = 0;
    try {
      const win = getCurrentWindow();
      const refresh = async () => {
        const request = ++latest;
        try {
          const value = await win.isMaximized();
          if (!disposed && request === latest) setMaximized(value);
        } catch {
          // Keep the last known state if the native window is closing.
        }
      };
      void refresh();
      void win.onResized(refresh).then(stop => {
        if (disposed) stop();
        else unlisten = stop;
      }).catch(() => {});
    } catch {
      // A browser preview has no Tauri window.
    }
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const maximizeLabel = maximized ? '還原' : '最大化';
  return (
    <div className={s.windows} data-tauri-drag-region="false">
      <button type="button" className={s.caption} title="最小化" aria-label="最小化" onClick={onMinimize}>
        <svg viewBox="0 0 12 12" aria-hidden><path d="M1 6.5h10" /></svg>
      </button>
      <button type="button" className={s.caption} title={maximizeLabel} aria-label={maximizeLabel} onClick={onMaximize}>
        <svg viewBox="0 0 12 12" aria-hidden>
          {maximized
            ? <path d="M3.5 3.5v-2h7v7h-2M1.5 3.5h7v7h-7z" />
            : <rect x="1.5" y="1.5" width="9" height="9" />}
        </svg>
      </button>
      <button type="button" className={`${s.caption} ${s.captionClose}`} title="關閉視窗" aria-label="關閉視窗" onClick={onClose}>
        <svg viewBox="0 0 12 12" aria-hidden><path d="M1 1l10 10M11 1L1 11" /></svg>
      </button>
    </div>
  );
}

export default function WindowControls({ onClose, onMinimize, onMaximize }: WindowControlsProps) {
  const handleClose = onClose ?? (() => callTauri('close'));
  const handleMinimize = onMinimize ?? (() => callTauri('minimize'));
  const handleMaximize = onMaximize ?? (() => callTauri('toggleMaximize'));

  if (getPlatform() === 'windows') {
    return <WindowsControls onClose={handleClose} onMinimize={handleMinimize} onMaximize={handleMaximize} />;
  }

  return (
    <div className={s.group}>
      <button
        type="button"
        className={`${s.btn} ${s.btnClose}`}
        title="關閉視窗"
        aria-label="關閉視窗"
        onClick={handleClose}
      >
        <svg
          className={s.glyph}
          width="8"
          height="8"
          viewBox="0 0 8 8"
          strokeWidth="1.2"
          strokeLinecap="round"
          strokeLinejoin="round"
          fill="none"
          aria-hidden
        >
          <path d="M2 2 L6 6" />
          <path d="M6 2 L2 6" />
        </svg>
      </button>

      <button
        type="button"
        className={`${s.btn} ${s.btnMin}`}
        title="最小化"
        aria-label="最小化"
        onClick={handleMinimize}
      >
        <svg
          className={s.glyph}
          width="8"
          height="8"
          viewBox="0 0 8 8"
          strokeWidth="1.2"
          strokeLinecap="round"
          strokeLinejoin="round"
          fill="none"
          aria-hidden
        >
          <path d="M1.5 4 L6.5 4" />
        </svg>
      </button>

      <button
        type="button"
        className={`${s.btn} ${s.btnMax}`}
        title="最大化"
        aria-label="最大化"
        onClick={handleMaximize}
      >
        <svg
          className={s.glyph}
          width="8"
          height="8"
          viewBox="0 0 8 8"
          strokeWidth="1.2"
          strokeLinecap="round"
          strokeLinejoin="round"
          fill="none"
          aria-hidden
        >
          <path d="M2 2 L6 2 L6 6 L2 6 Z" />
        </svg>
      </button>
    </div>
  );
}
