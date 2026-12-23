/**
 * 錄音安全詢問：超過 30 分鐘沒有人聲時跳出，問要不要結束錄音。
 *
 * 掛在 App 根，因為錄音在背景持續時使用者可能在任何頁面。外觀沿用
 * ConfirmDialog 的樣式。倒數結束沒有回應，就由 recordingSessionSafetyService
 * 自動結束並儲存（這個元件只負責顯示與兩顆按鈕）。
 *
 * 預設焦點在「繼續錄音」：誤按 Enter 不會把還在上的課結束掉。
 */

import { useEffect, useState } from 'react';
import { recordingSessionService } from '../services/recordingSessionService';
import s from './ConfirmDialog.module.css';

export default function RecordingSafetyPrompt() {
  const [deadlineMs, setDeadlineMs] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(
    () =>
      recordingSessionService.subscribe((state) => {
        const next = state.safetyPrompt?.deadlineMs ?? null;
        setDeadlineMs((prev) => (prev === next ? prev : next));
      }),
    [],
  );

  useEffect(() => {
    if (deadlineMs === null) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, [deadlineMs]);

  useEffect(() => {
    if (deadlineMs === null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      recordingSessionService.keepRecordingAfterSilencePrompt();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [deadlineMs]);

  if (deadlineMs === null) return null;

  const secondsLeft = Math.max(0, Math.ceil((deadlineMs - now) / 1000));

  return (
    <div className={s.backdrop} role="presentation" data-testid="recording-safety-prompt">
      <div
        className={s.card}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="rec-safety-title"
        aria-describedby="rec-safety-message"
      >
        <div className={s.titleRow}>
          <h2 id="rec-safety-title" className={s.title}>好像下課很久了，要結束錄音嗎？</h2>
        </div>
        <div id="rec-safety-message" className={s.message}>
          已經超過 30 分鐘沒有偵測到人聲。{'\n'}
          {secondsLeft} 秒後會自動結束錄音，並把錄音檔與字幕儲存到這台電腦。
        </div>
        <div className={s.actions}>
          <button
            type="button"
            className={s.btnCancel}
            onClick={() => void recordingSessionService.stop()}
          >
            結束並儲存
          </button>
          <button
            type="button"
            className={s.btnConfirm}
            onClick={() => recordingSessionService.keepRecordingAfterSilencePrompt()}
            autoFocus
          >
            繼續錄音
          </button>
        </div>
        <div className={s.kbdHints}>
          <span><b>ESC</b> 繼續錄音</span>
          <span><b>↵</b> 繼續錄音</span>
        </div>
      </div>
    </div>
  );
}
