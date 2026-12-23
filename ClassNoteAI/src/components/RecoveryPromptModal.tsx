import { useState } from 'react';
import { AlertTriangle, Save, Trash2, X, Loader2, Sparkles } from 'lucide-react';
import {
    recordingRecoveryService,
    type RecoverableSession,
} from '../services/recordingRecoveryService';
import { confirmService } from '../services/confirmService';
import { toastService } from '../services/toastService';
import s from './RecoveryPromptModal.module.css';

/**
 * v0.5.2 crash-recovery modal. Replaces the MVP `window.confirm()` in
 * App.tsx with a proper list UI, because a user with multiple crashed
 * sessions (rare but possible across several days of laptop-lid-close
 * "sleep"-kill events) shouldn't be forced through N sequential
 * blocking dialogs.
 */

interface Props {
    sessions: RecoverableSession[];
    onSessionResolved: (lectureId: string) => void;
    onAllResolved: () => void;
}

type ActionState = { inFlight: boolean; error?: string; done?: boolean };

export default function RecoveryPromptModal({
    sessions,
    onSessionResolved,
    onAllResolved,
}: Props) {
    const [states, setStates] = useState<Record<string, ActionState>>({});

    if (sessions.length === 0) return null;

    const setActionState = (id: string, st: ActionState) => {
        setStates((prev) => ({ ...prev, [id]: st }));
    };

    const handleRecover = async (session: RecoverableSession) => {
        setActionState(session.lectureId, { inFlight: true });
        try {
            const path = await recordingRecoveryService.recover(
                session.lectureId,
                session.durationSeconds,
                session.finalizedPath,
            );
            console.log(`[Recovery] Recovered ${session.lectureId} → ${path}`);
            // 補跑正常結束時會做的索引與摘要；失敗只記在任務清單。
            void import('../services/recordingSessionService')
                .then((m) => m.recordingSessionService.processRecoveredLecture(session.lectureId))
                .catch((err) => console.warn('[Recovery] background tasks failed to start', err));
            setActionState(session.lectureId, { inFlight: false, done: true });
            onSessionResolved(session.lectureId);
            // 還原完對話框就關了，使用者要知道還原到哪一堂、去哪裡聽。
            window.dispatchEvent(new CustomEvent('classnote-courses-changed'));
            const seconds = Math.round(session.durationSeconds);
            // Stays up long enough to read and click: it is the only pointer to
            // where the recording went once the dialog has closed.
            toastService.show({
                type: 'success',
                message: '錄音已還原',
                detail: `「${session.lecture.title || '未命名課堂'}」的 ${
                    seconds >= 60 ? `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒` : `${seconds} 秒`
                }錄音可以回放了。`,
                durationMs: 15_000,
                action: {
                    label: '開啟課堂',
                    navRequest: {
                        kind: 'lecture',
                        courseId: session.lecture.courseId,
                        lectureId: session.lectureId,
                    },
                },
            });
            if (sessions.length === 1) onAllResolved();
        } catch (err) {
            setActionState(session.lectureId, {
                inFlight: false,
                error: err instanceof Error ? err.message : String(err),
            });
        }
    };

    const handleDiscard = async (session: RecoverableSession) => {
        const ok = await confirmService.ask({
            title: '丟棄這段錄音？',
            message: `「${session.lecture.title || '未命名課堂'}」約 ${formatDuration(session.durationSeconds)} 的錄音和字幕會被刪除，無法復原。`,
            confirmLabel: '丟棄',
            cancelLabel: '保留',
            variant: 'danger',
        });
        if (!ok) return;
        setActionState(session.lectureId, { inFlight: true });
        try {
            await recordingRecoveryService.discard(session.lectureId, true);
            console.log(`[Recovery] Discarded ${session.lectureId}`);
            setActionState(session.lectureId, { inFlight: false, done: true });
            onSessionResolved(session.lectureId);
            if (sessions.length === 1) onAllResolved();
        } catch (err) {
            setActionState(session.lectureId, {
                inFlight: false,
                error: err instanceof Error ? err.message : String(err),
            });
        }
    };

    const handleSkipUntilNextLaunch = (session: RecoverableSession) => {
        onSessionResolved(session.lectureId);
        if (sessions.length === 1) onAllResolved();
    };

    const formatDuration = (seconds: number): string => {
        if (seconds < 60) return `${seconds} 秒`;
        const m = Math.round(seconds / 60);
        if (m < 60) return `${m} 分鐘`;
        const h = Math.floor(m / 60);
        const rem = m % 60;
        return rem === 0 ? `${h} 小時` : `${h} 小時 ${rem} 分`;
    };

    const formatStarted = (iso: string | null): string => {
        if (!iso) return '時間未知';
        try {
            const d = new Date(iso);
            return d.toLocaleString('zh-TW', {
                month: 'short',
                day: 'numeric',
                hour: '2-digit',
                minute: '2-digit',
            });
        } catch {
            return iso;
        }
    };

    const remaining = sessions.filter((sess) => !states[sess.lectureId]?.done);
    const anyInFlight = remaining.some((sess) => states[sess.lectureId]?.inFlight);

    const bulkRun = async (
        fn: (sess: RecoverableSession) => Promise<void>,
    ) => {
        for (const sess of remaining) {
            const cur = states[sess.lectureId];
            if (cur?.done || cur?.inFlight) continue;
            // eslint-disable-next-line no-await-in-loop
            await fn(sess);
        }
    };

    const handleRecoverAll = () => bulkRun(handleRecover);
    const handleDiscardAll = async () => {
        const ok = await confirmService.ask({
            title: `丟棄全部 ${remaining.length} 筆錄音？`,
            message: '這些未完成的錄音和字幕會被刪除，無法復原。',
            confirmLabel: '全部丟棄',
            cancelLabel: '保留',
            variant: 'danger',
        });
        if (!ok) return;
        await bulkRun(async (sess) => {
            setActionState(sess.lectureId, { inFlight: true });
            try {
                await recordingRecoveryService.discard(sess.lectureId, true);
                setActionState(sess.lectureId, { inFlight: false, done: true });
                onSessionResolved(sess.lectureId);
            } catch (err) {
                setActionState(sess.lectureId, {
                    inFlight: false,
                    error: err instanceof Error ? err.message : String(err),
                });
            }
        });
        if (remaining.every((sess) => states[sess.lectureId]?.done)) onAllResolved();
    };

    return (
        <div className={s.backdrop}>
            <div className={s.card}>
                <div className={s.header}>
                    <div className={s.headerIcon}>
                        <AlertTriangle />
                    </div>
                    <div className={s.headerText}>
                        <div className={s.eyebrow}>CRASH RECOVERY</div>
                        <h2 className={s.title}>
                            未完成的錄音（{remaining.length}）
                        </h2>
                        <p className={s.description}>
                            上次錄音中斷了。還原後，可以在原本的課堂播放已儲存的音訊。
                        </p>
                    </div>
                    {remaining.length > 1 && (
                        <div className={s.bulkRow}>
                            <button
                                onClick={handleRecoverAll}
                                disabled={anyInFlight}
                                className={`${s.bulkBtn} ${s.bulkRecover}`}
                                title="還原每一筆未處理的錄音"
                            >
                                <Sparkles size={12} />
                                全部還原
                            </button>
                            {!remaining.some(session => session.finalizedPath) && <button
                                onClick={handleDiscardAll}
                                disabled={anyInFlight}
                                className={`${s.bulkBtn} ${s.bulkDiscard}`}
                                title="丟棄每一筆未處理的錄音"
                            >
                                <Trash2 size={12} />
                                全部丟棄
                            </button>}
                        </div>
                    )}
                </div>

                <div className={s.list}>
                    {sessions.map((session) => {
                        const state = states[session.lectureId] || { inFlight: false };
                        if (state.done) return null;
                        const resolving = state.inFlight;

                        return (
                            <div
                                key={session.lectureId}
                                className={`${s.row} ${resolving ? s.rowResolving : ''}`}
                            >
                                <div className={s.rowMeta}>
                                    <div className={s.rowTitle}>
                                        {session.lecture.title || '（未命名課堂）'}
                                    </div>
                                    <div className={s.rowSub}>
                                        <span>約 {formatDuration(session.durationSeconds)}</span>
                                        <span>·</span>
                                        <span>{formatStarted(session.startedAt)}</span>
                                        <span>·</span>
                                        <span>{(session.bytes / 1_000_000).toFixed(1)} MB</span>
                                        {session.transcriptSegments > 0 && (
                                            <>
                                                <span>·</span>
                                                <span className={s.rowSubAccent}>
                                                    含 {session.transcriptSegments} 段已轉錄字幕
                                                </span>
                                            </>
                                        )}
                                    </div>
                                    {state.error && (
                                        <div className={s.rowError}>
                                            <span>錯誤：{state.error}</span>
                                            <button
                                                onClick={() => handleSkipUntilNextLaunch(session)}
                                                className={s.rowSkip}
                                                title="本次啟動先跳過此項目；下次啟動仍會再次出現"
                                            >
                                                暫時跳過
                                            </button>
                                        </div>
                                    )}
                                </div>
                                {session.finalizedPath ? (
                                    <button
                                        onClick={() => handleSkipUntilNextLaunch(session)}
                                        disabled={state.inFlight}
                                        className={s.rowBtn}
                                    >
                                        下次再處理
                                    </button>
                                ) : <button
                                    onClick={() => handleDiscard(session)}
                                    disabled={state.inFlight}
                                    className={`${s.rowBtn} ${s.rowDiscard}`}
                                >
                                    <Trash2 size={12} />
                                    丟棄
                                </button>}
                                <button
                                    onClick={() => handleRecover(session)}
                                    disabled={state.inFlight}
                                    className={`${s.rowBtn} ${s.rowRecover}`}
                                >
                                    {state.inFlight ? (
                                        <Loader2 size={12} className={s.spin} />
                                    ) : (
                                        <Save size={12} />
                                    )}
                                    還原
                                </button>
                            </div>
                        );
                    })}
                </div>

                <div className={s.footer}>
                    <span className={s.footerNote}>
                        <X size={11} />
                        關閉本視窗前請先處理所有項目
                    </span>
                </div>
            </div>
        </div>
    );
}
