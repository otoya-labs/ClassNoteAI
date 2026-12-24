import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import { FileText, BookOpen } from 'lucide-react';
import type { AppSettings, Course, Lecture } from '../../types';
import { storageService } from '../../services/storageService';
import { toastService } from '../../services/toastService';
import { confirmService } from '../../services/confirmService';
import { RecordingStorageError } from '../../services/recordingStorage';
import {
    useRecordingSession,
    fmtElapsed,
} from './useRecordingSession';
import { courseColor } from './courseColor';
import FloatingNotesPanel from './FloatingNotesPanel';
import { useAppSettings } from './useAppSettings';
import { addExamMark, getExamMarks } from '../../services/examMarksStore';
import { transcriptionService } from '../../services/transcriptionService';
import { LecturePdf, useLecturePdf } from './LecturePdf';
import { keymapService } from '../../services/keymapService';
import { SHORTCUTS_CHANGE_EVENT } from '../../services/__contracts__/keymapService.contract';
import s from './H18RecordingPage.module.css';

/** Backlog beyond which the caption on screen is no longer what was just said. */
const MARK_LAG_SEC = 3;

export interface H18RecordingPageProps {
    courseId: string;
    lectureId: string;
    onBack: () => void;
}

type RecLayout = 'A' | 'B' | 'C';

const FINISH_STEPS = [
    { key: 'transcribe', label: '整理字幕', hint: '轉錄錄音結束前的最後幾句話' },
    { key: 'segment', label: '儲存錄音', hint: '將錄音檔寫入電腦' },
    { key: 'index', label: '儲存字幕', hint: '保留每句字幕的時間位置' },
    { key: 'summary', label: '更新課堂紀錄', hint: '記下錄音時長與檔案位置' },
    { key: 'done', label: '完成', hint: '回到課程後即可複習' },
] as const;

type FinishStepKey = (typeof FINISH_STEPS)[number]['key'];

export default function H18RecordingPage({
    courseId,
    lectureId,
    onBack,
}: H18RecordingPageProps) {
    const [lecture, setLecture] = useState<Lecture | null>(null);
    const [course, setCourse] = useState<Course | null>(null);
    const { settings, update: updateSettings } = useAppSettings();
    const persistedLayout = settings?.appearance?.recordingLayout;
    const [chosenLayout, setLayoutState] = useState<RecLayout>();
    const pdfPath = lecture?.id === lectureId ? lecture.pdf_path : undefined;
    const videoPath = lecture?.id === lectureId ? lecture.video_path : undefined;
    const preferred = chosenLayout ?? persistedLayout;
    const layout = preferred && (preferred !== 'C' || videoPath)
        ? preferred
        : pdfPath ? 'A' : 'B';
    const [starting, setStarting] = useState(false);
    const { importing, pickPdf, pickedFile } = useLecturePdf(courseId, lectureId, 'recording', updated => {
        setLecture(updated);
        setLayoutState('A');
    });
    const setLayout = (next: RecLayout) => {
        setLayoutState(next);
        void updateSettings({
            appearance: {
                ...(settings?.appearance || {}),
                recordingLayout: next,
            },
        });
    };
    const [followMode, setFollowMode] = useState(true);
    const [notesOpen, setNotesOpen] = useState(false);

    const shared = useRecordingSession({ courseId, lectureId });
    // The singleton keeps a stopped session for other subscribers. A new
    // lecture must not inherit its clock, captions or transport controls.
    const differentLecture = !!shared.state.lectureId && shared.state.lectureId !== lectureId;
    const otherBusy = differentLecture && (shared.isRecording || shared.isPaused || shared.isStopping);
    const session = differentLecture ? {
        ...shared,
        status: 'idle' as const,
        stopPhase: 'idle' as const,
        elapsed: 0,
        segments: [],
        currentText: '',
        error: null,
    } : shared;
    const [finishSnapshot, setFinishSnapshot] = useState<{
        lectureId: string;
        count: number;
        elapsed: number;
        savedDuration?: number;
    } | null>(null);
    const finishOpen = finishSnapshot?.lectureId === lectureId;

    // 安全閥自動結束（靜音太久／達時數上限）不會經過 handleStop，
    // 這裡補開同一個儲存進度畫面，使用者回來時看得到結果。
    const autoFinishShownRef = useRef<string | null>(null);
    const autoStopped = !differentLecture && !!shared.state.autoStopReason
        && (session.status === 'stopping' || session.status === 'stopped');
    useEffect(() => {
        if (!autoStopped || autoFinishShownRef.current === lectureId) return;
        autoFinishShownRef.current = lectureId;
        setFinishSnapshot(prev => prev ?? {
            lectureId,
            count: session.segments.length,
            elapsed: session.elapsed,
        });
    }, [autoStopped, lectureId, session.segments.length, session.elapsed]);

    // Map session.stopPhase → step index. While the user is on the
    // overlay we read the real phase from useRecordingSession instead
    // of running a dummy timer. The 'idle' phase (before stop ran) maps
    // to step 0; 'done' maps to the last step.
    const finishStep = useMemo<number>(() => {
        const idx = FINISH_STEPS.findIndex(
            (s) => s.key === (session.stopPhase as FinishStepKey),
        );
        return idx >= 0 ? idx : 0;
    }, [session.stopPhase]);
    const finishedDone = session.stopPhase === 'done';
    const finishFailed = session.stopPhase === 'failed';
    const audioOutcome = differentLecture ? undefined : shared.state.audioOutcome;

    // The timer is a wall-clock estimate. Use the persisted audio sample
    // duration when available, without delaying the completion button.
    useEffect(() => {
        if (!finishOpen || !finishedDone) return;
        let cancelled = false;
        void storageService.getLecture(lectureId).then((saved) => {
            if (cancelled || !saved || saved.duration <= 0) return;
            setFinishSnapshot(prev => prev && { ...prev, savedDuration: saved.duration });
        }).catch(() => { /* Keep the elapsed time if the read fails. */ });
        return () => { cancelled = true; };
    }, [finishOpen, finishedDone, lectureId]);

    // Load lecture + course meta
    useEffect(() => {
        let cancelled = false;
        Promise.all([
            storageService.getLecture(lectureId),
            storageService.getCourse(courseId),
        ]).then(([lec, c]) => {
            if (cancelled) return;
            setLecture(lec);
            setCourse(c);
        });
        return () => {
            cancelled = true;
        };
    }, [lectureId, courseId]);

    // v0.7.x: 不再 auto-start。使用者進到這頁可能是「準備錄音」(從首頁
    // 下一堂或 rail [+] 進來) 或「中斷後回來」。一律由使用者明確按
    // transport bar 的 ● 開始錄音 才啟動 session.start()，避免 mic
    // 在使用者沒準備好時就被搶走。

    // S3a-4: floating-notes shortcut now goes through keymapService —
    // user-customisable from PKeyboard, default Mod+Shift+N.
    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            if (keymapService.matchesEvent('floatingNotes', e)) {
                e.preventDefault();
                setNotesOpen((v) => !v);
            }
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, []);

    // S3a-3: re-render the 筆記 chip when the user remaps floatingNotes.
    const [, setShortcutsTick] = useState(0);
    useEffect(() => {
        const onChange = () => setShortcutsTick((n) => n + 1);
        window.addEventListener(SHORTCUTS_CHANGE_EVENT, onChange);
        return () =>
            window.removeEventListener(SHORTCUTS_CHANGE_EVENT, onChange);
    }, []);
    const floatingNotesLabel = keymapService.getDisplayLabel('floatingNotes');

    const handleStart = async (): Promise<void> => {
        if (starting || importing || lecture?.id !== lectureId) return;
        setStarting(true);
        let promoted = false;
        let storageError: RecordingStorageError | null = null;
        try {
            // Crash recovery only scans 'recording' rows. Promote drafts
            // before audio can reach disk and roll back failed attempts.
            if (lecture.status === 'draft') {
                await storageService.updateLectureStatus(lectureId, 'recording');
                promoted = true;
            }
            await session.start();
        } catch (err) {
            if (promoted) {
                try {
                    await storageService.updateLectureStatus(lectureId, 'draft');
                } catch (restoreError) {
                    console.warn('[H18RecordingPage] Could not restore draft', restoreError);
                    toastService.error('無法還原待錄音狀態', '請重新開啟課堂確認。');
                }
            }
            if (err instanceof RecordingStorageError) storageError = err;
            else toastService.error('無法開始錄音', (err as Error)?.message || String(err));
        } finally {
            setStarting(false);
        }
        // A toast cuts this off after two lines and leaves by itself. Someone
        // about to look at their slides must not miss that nothing is recorded.
        if (storageError && await confirmService.ask({
            title: '還沒開始錄音',
            message: storageError.message,
            confirmLabel: '再試一次',
            cancelLabel: '先不錄',
            variant: 'danger',
        })) {
            await handleStart();
        }
    };

    const handleStop = async () => {
        // S3h: 結束 = 不可逆 (停止 mic + finalize pipeline)，先過 themed
        // confirm gate。Cancel → 留在錄音中，session 不動。
        const ok = await confirmService.ask({
            title: '結束錄音？',
            message: '將停止錄音，並把錄音檔與字幕儲存到這台電腦。',
            confirmLabel: '結束',
            cancelLabel: session.status === 'paused' ? '維持暫停' : '繼續錄音',
            variant: 'default',
        });
        if (!ok) return;

        setFinishSnapshot({ lectureId, count: session.segments.length, elapsed: session.elapsed });
        await session.stop();
    };

    const handleFinishDone = () => {
        setFinishSnapshot(null);
        onBack();
    };

    const handlePauseResume = () => {
        if (session.status === 'recording') void session.pause();
        else if (session.status === 'paused') {
            // cp75.33 — DO NOT swallow with `void`. cp75.25 made
            // recordingSessionService.resume() propagate audio-recorder
            // errors (audioContext failed, getUserMedia rejected). The
            // service already fires a user-facing toast, so the UI just
            // needs to log + consume the rejection here so it doesn't
            // become an unhandled promise.
            session.resume().catch((err) => {
                console.warn('[H18RecordingPage] resume failed:', err);
            });
        }
    };

    const handleAddMark = () => {
        // When captions lag, the text on screen is an earlier sentence. Keep
        // only the time; review and export look up the caption spoken then.
        const lagging = transcriptionService.getBacklogSec() >= MARK_LAG_SEC;
        // Committing a caption clears the interim text, but the committed
        // sentence is still visible. Match the text shown in SubPane.
        const last = session.segments[session.segments.length - 1];
        const source = (last?.displayText || last?.text || '').trim();
        const interim = session.currentText?.trim();
        const text = lagging ? '' : interim && interim !== source ? interim
            : settings?.subtitle?.display_mode === 'zh' && last?.displayTranslation?.trim()
                ? last.displayTranslation.trim() : source;
        const result = addExamMark(lectureId, {
            elapsedSec: session.elapsed,
            text,
            markedAtMs: Date.now(),
        });
        if (result === 'failed') return; // The store reports storage errors.
        if (result === 'duplicate') {
            toastService.info('這個時間附近已有考點', fmtElapsed(session.elapsed));
            return;
        }
        const total = getExamMarks(lectureId).length;
        const preview = text.length > 60 ? text.slice(0, 60) + '…' : text;
        toastService.info(
            text ? '已標記考點' : '已標記時間',
            `${fmtElapsed(session.elapsed)} · 共 ${total} 個標記${
                preview ? ' · ' + preview : lagging ? ' · 字幕還沒跟上，存好後會補上這個時間的句子' : ''}`,
        );
    };

    const canImport = lecture?.id === lectureId && !importing && !starting && !finishOpen
        && session.status !== 'stopping' && session.status !== 'stopped';
    const handleImport = () => { if (canImport) void pickPdf(); };

    const isRunning = session.status === 'recording' || session.status === 'paused';
    const isPaused = session.status === 'paused';
    const accent = courseColor(courseId);

    return (
        <div className={s.page}>
            {/* Hero — breadcrumb + layout switcher + 筆記 + 匯入 (per prototype) */}
            <div className={s.hero}>
                <div className={s.crumb}>
                    <button
                        type="button"
                        onClick={onBack}
                        className={s.crumbBack}
                        title={course?.title ? `返回 ${course.title}` : '返回課程'}
                    >
                        ← {course?.title || '返回課程'}
                    </button>
                    {course && <span className={s.crumbDivider}>/</span>}
                    <span className={s.crumbLecture}>
                        {lecture?.title || '載入課堂…'}
                    </span>
                    {isPaused && (
                        <span className={s.pauseTag} aria-label="已暫停">
                            PAUSED
                        </span>
                    )}
                </div>

                <div className={s.layoutSwitcher}>
                    {([
                        { k: 'A', label: '雙欄', title: '並排閱讀 PDF 和字幕' },
                        { k: 'B', label: '字幕專注', title: '放大顯示字幕' },
                        { k: 'C', label: '影片', title: '並排播放影片和閱讀字幕' },
                    ] as const).map((o) => (o.k !== 'C' || videoPath) && (
                        <button
                            key={o.k}
                            type="button"
                            onClick={() => setLayout(o.k)}
                            aria-pressed={layout === o.k}
                            className={`${s.layoutBtn} ${layout === o.k ? s.layoutBtnActive : ''}`}
                            title={o.title}
                        >
                            {o.label}
                        </button>
                    ))}
                </div>

                {/* 筆記 toggle — 浮動 markdown 筆記窗 (floatingNotes) */}
                <button
                    type="button"
                    onClick={() => setNotesOpen((v) => !v)}
                    className={`${s.heroBtn} ${notesOpen ? s.heroBtnActive : ''}`}
                    title={`筆記 ${floatingNotesLabel}`}
                >
                    ✎ 筆記
                    <span className={s.heroBtnKbd}>{floatingNotesLabel}</span>
                </button>

                {pdfPath && (
                    <button
                        type="button"
                        className={`${s.heroBtn} ${s.materialName}`}
                        onClick={() => setLayout('A')}
                        title={`在雙欄開啟 ${pdfPath}`}
                    >
                        {pdfPath.split(/[\\/]/).pop()}
                    </button>
                )}
                <button
                    type="button"
                    onClick={handleImport}
                    disabled={!canImport}
                    className={s.heroBtnDashed}
                    title="選擇 PDF 教材"
                >
                    {importing ? '匯入中…' : pdfPath ? '更換教材' : '⤓ 匯入教材'}
                </button>
            </div>

            <div className={layout === 'B' ? s.bodyB : s.body}>
                {/* Keep the reader mounted so a focus-mode round trip preserves page and zoom. */}
                {(layout === 'A' || pdfPath) && (
                    <div className={s.slideMain} hidden={layout !== 'A'}>
                        {pdfPath ? (
                            <LecturePdf
                                key={`${lectureId}:${pdfPath}`}
                                lectureId={lectureId}
                                path={pdfPath}
                                data={pickedFile?.path === pdfPath ? pickedFile.data : undefined}
                            />
                        ) : (
                            <div className={s.slideEmpty}>
                                <BookOpen size={36} />
                                <div>尚未匯入教材</div>
                                <div className={s.slideEmptyHint}>可以直接開始錄音，也可以選擇 PDF 對照字幕。</div>
                                <button type="button" className={s.slideImportBtn} disabled={!canImport} onClick={handleImport}>
                                    選擇 PDF
                                </button>
                            </div>
                        )}
                    </div>
                )}
                {layout === 'C' && videoPath && (
                    <video className={s.videoPanel} controls src={convertFileSrc(videoPath)} />
                )}
                <SubPane
                    session={session}
                    focus={layout === 'B'}
                    follow={followMode}
                    mode={settings?.subtitle?.display_mode ?? 'both'}
                    fontSize={settings?.subtitle?.font_size}
                    translation={settings?.translation}
                />
            </div>

            {/* Transport bar — per prototype RV2Transport */}
            <div className={s.transport}>
                {/* Recording dot + elapsed (replaces the big mic circle) */}
                <div className={s.recIndicator}>
                    <span
                        className={`${s.recDot} ${session.status === 'recording' ? s.recDotLive : ''}`}
                    />
                    <span className={s.recTime}>{fmtElapsed(session.elapsed)}</span>
                </div>

                {/* idle 狀態 = 明確紅色 ● 開始錄音；其他狀態走 pause/resume/finished */}
                <button
                    data-agent-id={session.status === 'idle' ? 'recording.start' : undefined}
                    type="button"
                    onClick={isRunning ? handlePauseResume : handleStart}
                    disabled={otherBusy || starting || (session.status === 'idle' && (importing || lecture?.id !== lectureId))
                        || session.status === 'stopping' || session.status === 'stopped'}
                    className={`${s.transportBtn} ${session.status === 'idle' ? s.transportBtnRedFill : ''} ${isPaused ? s.transportBtnRedFill : ''} ${session.status === 'recording' ? s.transportBtnInvert : ''}`}
                >
                    {session.status === 'idle' && (otherBusy ? '另一堂課尚未結束' : starting ? '準備錄音中…' : '● 開始錄音')}
                    {session.status === 'recording' && '暫停'}
                    {isPaused && '繼續錄'}
                    {session.status === 'stopping' && '處理中'}
                    {session.status === 'stopped' && '已結束'}
                </button>

                {/* 跟隨模式 toggle */}
                <button
                    type="button"
                    onClick={() => setFollowMode((v) => !v)}
                    className={`${s.transportBtn} ${followMode ? s.transportBtnFollow : ''}`}
                    title="自動捲動到最新字幕"
                    aria-pressed={followMode}
                    style={
                        followMode
                            ? ({ '--accent': accent } as React.CSSProperties)
                            : undefined
                    }
                >
                    <span
                        className={s.followDot}
                        style={{ background: followMode ? accent : 'var(--h18-text-faint)' }}
                    />
                    跟隨模式
                </button>

                {/* ⚑ 標記考點 */}
                <button
                    type="button"
                    onClick={handleAddMark}
                    disabled={!isRunning}
                    className={s.transportBtn}
                    title="把目前句子標為考點"
                >
                    ⚑ 標記考點
                </button>

                <div className={s.transportSpacer} />

                {/* S1.4 — singleton stopPhase progress hint (inline). The
                 *  5-step finish overlay below renders the same data as a
                 *  modal; this inline hint catches the case where stopPhase
                 *  surfaces while the modal is closed (e.g. retry-from-failed
                 *  shown on next mount). Sprint 2 真實 6-step pipeline 完成後
                 *  才會看到 transcribe → segment → index 全程；目前最常見的
                 *  自然觀察是 transcribe → done 跟 failed。 */}
                {session.status === 'recording' && !!shared.state.asrLagSec && !differentLecture && (
                    <span
                        className={s.transportStatus}
                        title="這台電腦辨識的速度暫時跟不上講話的速度。錄音完整保留，字幕會慢慢補上。"
                    >
                        字幕落後約 {shared.state.asrLagSec} 秒 · 錄音不受影響
                    </span>
                )}
                {isRunning && !!shared.state.audioGapSec && !differentLecture && (
                    <span
                        className={s.transportError}
                        title="計時照時鐘走，錄音長度照實際收到的聲音算。兩者差太多，代表有一段聲音沒有錄進去。請讓這個視窗保持看得到，並關掉其他吃資源的程式。"
                    >
                        ⚠ 約 {shared.state.audioGapSec} 秒的聲音沒有錄到
                    </span>
                )}
                {session.stopPhase === 'transcribe' && (
                    <span className={s.transportStatus}>正在收尾字幕…</span>
                )}
                {session.stopPhase === 'segment' && (
                    <span className={s.transportStatus}>正在儲存錄音…</span>
                )}
                {session.stopPhase === 'index' && (
                    <span className={s.transportStatus}>正在儲存字幕…</span>
                )}
                {session.stopPhase === 'summary' && (
                    <span className={s.transportStatus}>
                        正在更新課堂紀錄…
                    </span>
                )}
                {session.stopPhase === 'failed' && (
                    <span
                        className={s.transportError}
                        style={{ color: 'var(--h18-hot)' }}
                    >
                        儲存失敗{shared.state.unsaved?.subtitlesSaved ? ' · 字幕已存好' : ''}
                    </span>
                )}

                {session.error && session.stopPhase !== 'failed' && (
                    <span className={s.transportError} title={session.error}>
                        ⚠ {session.error}
                    </span>
                )}

                {/* 結束 · 儲存 — red bg, primary action right */}
                <button
                    type="button"
                    onClick={handleStop}
                    disabled={!isRunning || importing}
                    className={s.transportBtnFinish}
                    title="停止錄音並儲存"
                >
                    結束 · 儲存
                </button>
            </div>

            {/* Floating notes window (⌘⇧N) — autosaves to userNotesStore */}
            {notesOpen && (
                <FloatingNotesPanel
                    lectureId={lectureId}
                    lectureTitle={lecture?.title}
                    onClose={() => setNotesOpen(false)}
                />
            )}

            {/* RV2 Finishing Overlay */}
            {finishOpen && (
                <div className={s.finishScrim}>
                    <div className={s.finishCard}>
                        <div className={s.finishHead}>
                            <div className={s.finishEyebrow}>
                                {shared.state.autoStopReason === 'long_silence'
                                    ? '課堂錄音 · 太久沒有人聲，已自動結束'
                                    : shared.state.autoStopReason === 'hard_duration_cap'
                                      ? '課堂錄音 · 已達時數上限，自動結束'
                                      : '課堂錄音'}
                            </div>
                            <h2 className={s.finishTitle}>
                                {finishFailed ? '還沒全部存好'
                                    : audioOutcome === 'copied' ? '課堂已儲存，音檔另外存放'
                                    : audioOutcome ? '課堂已儲存，但沒有音檔'
                                    : finishedDone ? '課堂已儲存' : '正在儲存課堂'}
                            </h2>
                            <div className={s.finishSub}>
                                {/* stop() clears the live buffer after detaching the
                                    session subscriber. Its snapshot retains final captions. */}
                                {fmtElapsed(finishSnapshot.savedDuration ?? Math.max(session.elapsed, finishSnapshot.elapsed))}
                                {' · '}{session.state.segments.length || finishSnapshot.count} 句字幕
                            </div>
                        </div>
                        {!finishFailed && !audioOutcome && <div className={s.finishSteps}>
                            {FINISH_STEPS.map((step, i) => {
                                // When the whole pipeline is finished
                                // (stopPhase === 'done'), every step gets
                                // the ✓ — including the last one ('完成')
                                // itself. Otherwise the last row stays
                                // stuck on the spinner / number icon even
                                // after everything's done.
                                const state = finishedDone
                                    ? 'done'
                                    : i < finishStep
                                      ? 'done'
                                      : i === finishStep
                                        ? 'active'
                                        : 'pending';
                                return (
                                    <div
                                        key={step.key}
                                        className={`${s.stepRow} ${state === 'done' ? s.stepDone : ''} ${state === 'active' ? s.stepActive : ''}`}
                                    >
                                        <div className={s.stepIcon}>
                                            {state === 'done' ? '✓' : i + 1}
                                        </div>
                                        <div>
                                            <div className={s.stepLabel}>{step.label}</div>
                                            <div className={s.stepHint}>{step.hint}</div>
                                        </div>
                                    </div>
                                );
                            })}
                        </div>}
                        <div className={s.finishFoot}>
                            <span className={s.finishHint}>
                                {finishFailed
                                    ? '儲存失敗，請檢查錄音和字幕。'
                                    : audioOutcome === 'copied'
                                    ? '音檔在你剛才選的位置。'
                                    : audioOutcome === 'discarded'
                                    ? '你選擇了不存音檔。'
                                    : finishedDone
                                    ? '可以回到課程了。'
                                    : session.stopPhase === 'transcribe' && shared.state.asrLagSec
                                    ? `還有約 ${fmtElapsed(shared.state.asrLagSec)} 的錄音正在轉成字幕，錄音已完整保留。`
                                    : session.stopPhase === 'transcribe' && shared.state.translationBacklog
                                    ? `還有 ${shared.state.translationBacklog} 句字幕正在翻成中文，錄音與英文字幕已完整保留。`
                                    : '處理中…請稍候。'}
                            </span>
                            <button
                                type="button"
                                onClick={handleFinishDone}
                                disabled={!finishedDone && !finishFailed}
                                className={s.finishBtn}
                            >
                                {finishFailed ? '回到課程' : finishedDone ? '完成 →' : '處理中…'}
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}

/* ────────── Helper components for layout variants ────────── */

interface SubPaneProps {
    session: ReturnType<typeof useRecordingSession>;
    focus: boolean;
    follow: boolean;
    mode: AppSettings['subtitle']['display_mode'];
    fontSize?: number;
    translation?: AppSettings['translation'];
}

/**
 * 自動翻譯開著、用的是預設的本機 TranslateGemma，但模型沒下載、服務也沒在跑
 * → 字幕只會出英文。翻譯管線把這當成「可選功能沒裝」默默略過，使用者不會
 * 知道原因，所以在字幕列上提示一次並帶去設定頁。
 */
function useLocalTranslationMissing(
    translation: AppSettings['translation'],
    status: string,
): boolean {
    const [missing, setMissing] = useState(false);
    const enabled = translation?.enabled !== false;
    const provider = translation?.provider ?? 'gemma';
    const customEndpoint = Boolean(translation?.gemma_endpoint?.trim());
    useEffect(() => {
        if (!enabled || provider !== 'gemma' || customEndpoint) {
            setMissing(false);
            return;
        }
        let cancelled = false;
        void invoke<{ model_present: boolean; sidecar_running: boolean }>('get_gemma_status')
            .then((st) => {
                if (!cancelled) setMissing(st?.model_present === false && st.sidecar_running === false);
            })
            .catch(() => {
                if (!cancelled) setMissing(false);
            });
        return () => { cancelled = true; };
        // status：開始／結束錄音時重查一次，剛下載完回來就會消失。
    }, [enabled, provider, customEndpoint, status]);
    return missing;
}

function SubPane({ session: liveSession, focus, follow, mode, fontSize, translation }: SubPaneProps) {
    // 結束錄音時服務會清空共用的字幕清單，之後遲到的辨識結果還會冒出半句
    // 「即時轉錄」。儲存完成的卡片還蓋在這一頁上時，背景不該變成「0 句」加
    // 一句殘字，所以結束後改顯示停止前最後看到的那份字幕。
    const lastSegmentsRef = useRef(liveSession.segments);
    const ended = liveSession.status === 'stopping' || liveSession.status === 'stopped';
    if (!ended || liveSession.segments.length > 0) lastSegmentsRef.current = liveSession.segments;
    const session = ended && liveSession.segments.length === 0
        ? { ...liveSession, segments: lastSegmentsRef.current, currentText: '' }
        : liveSession;
    const translationMissing = useLocalTranslationMissing(translation, liveSession.status);
    const last = session.segments[session.segments.length - 1];
    // Translation updates can also republish the last committed source
    // as the interim transcript. Show it only once, in the selected mode.
    const currentText = session.currentText !== (last?.displayText || last?.text)
        ? session.currentText : '';
    const streamRef = useRef<HTMLDivElement | null>(null);
    // Every subtitle update publishes a new array, including translations
    // that can grow existing rows. Only the follow switch pauses scrolling.
    useLayoutEffect(() => {
        const stream = streamRef.current;
        if (stream && follow) stream.scrollTop = stream.scrollHeight;
    }, [follow, focus, mode, fontSize, session.segments, currentText]);

    return (
        <div className={`${s.subPane} ${focus ? s.subPaneFocus : ''}`}>
            <div className={s.subHead}>
                <FileText size={12} />
                <span className={s.subHeadEyebrow}>
                    即時字幕
                </span>
                {translationMissing && (
                    <button
                        type="button"
                        className={s.subHeadHint}
                        title="自動翻譯已開啟，但這台電腦還沒有翻譯模型，所以字幕只會有英文。"
                        onClick={() => window.dispatchEvent(new CustomEvent('classnote-h18-nav-request', {
                            detail: { target: { kind: 'profile', tab: 'translate' } },
                        }))}
                    >
                        翻譯模型未安裝 · 前往設定
                    </button>
                )}
                <span className={s.subHeadCount}>{session.segments.length} 句</span>
            </div>
            <div
                ref={streamRef}
                className={s.subStream}
                role="log"
                aria-label="即時字幕"
            >
                {session.segments.length === 0 && !currentText && (
                    <div className={s.subEmpty}>
                        {session.status === 'recording'
                            ? '正在聆聽，辨識到英文語音後會顯示字幕。'
                            : session.status === 'paused'
                              ? '錄音已暫停。'
                              : session.status === 'idle'
                                ? '尚未錄音。開始錄音後，英文字幕會顯示在這裡。'
                                : '目前沒有字幕。'}
                    </div>
                )}
                {session.segments.map((seg) => {
                    // seg.startTime 是 epoch ms（subtitleService 直接收的）
                    // — 必須減 sessionStartMs 才會得到真正的 elapsed。
                    // 沒減的話顯示成 493706:38:19（≈ 56 年 = epoch 至今）。
                    const baseMs = session.sessionStartMs || 0;
                    const elapsedSec = baseMs > 0
                        ? Math.max(0, Math.floor((seg.startTime - baseMs) / 1000))
                        : 0;
                    const source = seg.displayText || seg.text;
                    const translated = seg.displayTranslation?.trim();
                    return (
                        <div key={seg.id} className={s.subRow}>
                            <div className={s.subTime}>
                                {fmtElapsed(elapsedSec) || '—'}
                            </div>
                            <div className={s.subEn} style={{ fontSize }}>
                                {mode === 'zh' && translated ? translated : source}
                            </div>
                            {mode === 'both' && translated && (
                                <div className={s.subZh} style={{ fontSize: fontSize && Math.round(fontSize * 0.9) }}>
                                    {translated}
                                </div>
                            )}
                        </div>
                    );
                })}
                {currentText && (
                    <div className={s.subCurrent}>
                        <div className={s.subCurrentEyebrow}>● 即時轉錄</div>
                        <div className={s.subCurrentText} style={{ fontSize }}>{currentText}</div>
                    </div>
                )}
            </div>
        </div>
    );
}
