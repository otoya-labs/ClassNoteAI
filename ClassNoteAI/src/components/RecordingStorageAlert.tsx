/**
 * 錄音寫不進硬碟時的提醒。掛在 App 根，因為錄音中使用者可能在任何頁面。
 *
 * - 錄音中寫不進去：跳出對話框，按過才收起；收起後上方仍留一條，直到恢復。
 *   開始真的少掉聲音時再跳一次。
 * - 結束後音檔或字幕沒存好：可以再試、另存到別處，或決定不存。先收起來也會
 *   留一條在上方，東西不會因此被丟掉。
 */

import { useEffect, useState } from 'react';
import { confirmService } from '../services/confirmService';
import {
  MAX_UNSAVED_MINUTES,
  formatSpan,
  storageAdvice,
} from '../services/recordingStorage';
import { recordingSessionService } from '../services/recordingSessionService';
import type {
  RecordingStorageAlert as LiveAlert,
  UnsavedRecording,
} from '../services/__contracts__/recordingSessionService.contract';
import dialog from './ConfirmDialog.module.css';
import s from './RecordingStorageAlert.module.css';

export default function RecordingStorageAlert() {
  const [live, setLive] = useState<LiveAlert>();
  const [unsaved, setUnsaved] = useState<UnsavedRecording>();
  /** 使用者已經看過並收起的是哪一種提醒。 */
  const [seen, setSeen] = useState<string>();

  useEffect(
    () =>
      recordingSessionService.subscribe((state) => {
        setLive(state.storageAlert);
        setUnsaved(state.unsaved);
      }),
    [],
  );

  const kind = unsaved ? 'unsaved' : live ? (live.lostSec > 0 ? 'losing' : 'live') : undefined;
  useEffect(() => {
    if (!kind) setSeen(undefined);
  }, [kind]);

  if (!kind) return null;

  if (seen === kind) {
    return (
      <div className={s.bar} role="alert" data-testid="recording-storage-bar">
        <span>
          {unsaved
            ? '⚠ 上一堂課還沒全部存好'
            : `⚠ 錄音寫不進硬碟，約 ${formatSpan(live!.unsavedSec)}只在記憶體`}
        </span>
        <button type="button" onClick={() => setSeen(undefined)}>
          {unsaved ? '處理' : '看說明'}
        </button>
      </div>
    );
  }

  return (
    <div className={dialog.backdrop} role="presentation" data-testid="recording-storage-alert">
      <div
        className={`${dialog.card} ${s.card}`}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="rec-storage-title"
        aria-describedby="rec-storage-message"
      >
        {unsaved ? (
          <UnsavedDialog unsaved={unsaved} onLater={() => setSeen(kind)} />
        ) : (
          <LiveDialog live={live!} onSeen={() => setSeen(kind)} />
        )}
      </div>
    </div>
  );
}

function Heading({ children }: { children: string }) {
  return (
    <div className={dialog.titleRow}>
      <span className={dialog.dangerIcon} aria-hidden>⚠</span>
      <h2 id="rec-storage-title" className={dialog.title}>{children}</h2>
    </div>
  );
}

function LiveDialog({ live, onSeen }: { live: LiveAlert; onSeen: () => void }) {
  const { what, fix } = storageAdvice(live.problem);
  return (
    <>
      <Heading>錄音現在寫不進硬碟</Heading>
      <div id="rec-storage-message" className={dialog.message}>
        <p><b>{what}。</b>{fix}</p>
        {live.lostSec > 0 ? (
          <p>
            {`已經有約 ${formatSpan(live.lostSec)}的聲音救不回來。`
              + `記憶體只留最近 ${MAX_UNSAVED_MINUTES} 分鐘，恢復之前會繼續少。`}
          </p>
        ) : (
          <p>
            {`錄音和字幕還在繼續。約 ${formatSpan(live.unsavedSec)}的聲音先放在記憶體，`
              + `最多留 ${MAX_UNSAVED_MINUTES} 分鐘，再久就會從最早的開始丟掉。`}
          </p>
        )}
        <p>處理好之後會自動接著寫，不用重新錄。這段時間請不要關掉 App。</p>
      </div>
      <div className={dialog.actions}>
        <button
          type="button"
          className={dialog.btnCancel}
          onClick={() => void recordingSessionService.stop()}
        >
          結束錄音
        </button>
        <button type="button" className={dialog.btnConfirm} onClick={onSeen} autoFocus>
          知道了，繼續錄
        </button>
      </div>
    </>
  );
}

function UnsavedDialog({ unsaved, onLater }: { unsaved: UnsavedRecording; onLater: () => void }) {
  const { audioProblem, diskSec, memorySec, subtitlesSaved, subtitleCount, busy, lastError } = unsaved;
  const advice = audioProblem && storageAdvice(audioProblem);

  const saveElsewhere = async () => {
    const { save } = await import('@tauri-apps/plugin-dialog');
    const path = await save({
      defaultPath: 'recording.wav',
      filters: [{ name: 'WAV', extensions: ['wav'] }],
    });
    if (path) await recordingSessionService.copyUnfinishedAudio(path);
  };

  const discard = async () => {
    const ok = await confirmService.ask({
      title: '不存了嗎？',
      message: [
        audioProblem && memorySec >= 1 ? `記憶體裡約 ${formatSpan(memorySec)}的聲音會消失，無法復原。` : '',
        audioProblem && diskSec >= 1 ? `已經在錄音資料夾裡的約 ${formatSpan(diskSec)}不會刪掉。` : '',
        subtitlesSaved ? '' : `還沒存好的 ${subtitleCount} 句字幕也會消失。`,
      ].filter(Boolean).join('\n'),
      confirmLabel: '不存了',
      cancelLabel: '先留著',
      variant: 'danger',
    });
    if (ok) await recordingSessionService.discardUnfinished();
  };

  return (
    <>
      <Heading>{audioProblem ? '音檔還沒存好' : '這堂課還沒全部存好'}</Heading>
      <div id="rec-storage-message" className={dialog.message}>
        {advice && <p><b>{advice.what}。</b>{advice.fix}</p>}
        <ul className={s.facts}>
          {audioProblem && diskSec >= 1 && <li>錄音資料夾裡有約 {formatSpan(diskSec)}的聲音。</li>}
          {audioProblem && memorySec >= 1 && (
            <li>約 {formatSpan(memorySec)}的聲音只在記憶體，關掉 App 就會不見。</li>
          )}
          <li>
            {subtitlesSaved
              ? `字幕 ${subtitleCount} 句已存好。`
              : `字幕 ${subtitleCount} 句還沒存進資料庫，關掉 App 可能會不見。`}
          </li>
          {!audioProblem && subtitlesSaved && <li>課堂資料還沒更新。</li>}
        </ul>
        {lastError && !busy && <p className={s.error} role="status">{lastError}</p>}
      </div>
      <div className={dialog.actions}>
        <button type="button" className={`${dialog.btnCancel} ${s.quiet}`} disabled={busy} onClick={() => void discard()}>
          不存了
        </button>
        <button type="button" className={dialog.btnCancel} disabled={busy} onClick={onLater}>
          稍後處理
        </button>
        {audioProblem && (
          <button type="button" className={dialog.btnCancel} disabled={busy} onClick={() => void saveElsewhere()}>
            另存到別處…
          </button>
        )}
        <button
          type="button"
          className={dialog.btnConfirm}
          disabled={busy}
          onClick={() => void recordingSessionService.retryUnfinished()}
        >
          {busy ? '儲存中…' : '再試一次'}
        </button>
      </div>
    </>
  );
}
