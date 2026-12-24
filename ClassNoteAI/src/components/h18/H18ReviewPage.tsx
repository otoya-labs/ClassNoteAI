/**
 * H18ReviewPage · v0.7.0 Phase 6.4
 *
 * 對應 docs/design/h18-deep/h18-review-page.jsx L436-895 (ReviewPage).
 * 取代 NotesView 的 review mode。Layout：
 *   ┌──────────────────────────── Hero ────────────────────────────┐
 *   │ TOC (220px)  │  Transcript (1fr)  │  Tabs (420px)            │
 *   └──────────────────── H18AudioPlayer (52px) ────────────────────┘
 *
 * 接到既有 backend：
 *  - lecture       → storageService.getLecture(id)
 *  - subtitles     → storageService.getSubtitles(id)
 *  - notes         → storageService.getNote(id)  (Note shape with sections + summary)
 *  - audio src     → resolveOrRecoverAudioPath → convertFileSrc
 *
 * 留白：
 *  - bilink concept hover (RVBilink) — concept extraction 沒做
 *  - "考點" tag — 沒 exam 欄位 (subtitle 也沒這 flag)
 *  - 概念圖 list — 同上
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FileText } from 'lucide-react';
import { convertFileSrc } from '@tauri-apps/api/core';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeSanitize from 'rehype-sanitize';
import { storageService } from '../../services/storageService';
import { resolveActiveProvider } from '../../services/llm/registry';
import { resolveOrRecoverAudioPath } from '../../services/audioPathService';
import { savedElsewhere } from '../../services/savedCopyFlag';
import type {
    Course,
    Lecture,
    Note,
    Subtitle,
    Section,
    QARecord,
    ActionItem,
} from '../../types';
import { courseColor } from './courseColor';
import { calendarDayKey } from '../../utils/calendarDate';
import { groupSubsBySections } from './groupSubsBySections';
import H18AudioPlayer from './H18AudioPlayer';
import H18RecordingPage from './H18RecordingPage';
import { LecturePdf, useLecturePdf } from './LecturePdf';
import { LectureEditDialog } from './LectureEditDialog';
import { RecoveryHintBanner } from './RecoveryHintBanner';
import { useRecordingSession, fmtElapsed } from './useRecordingSession';
import {
    loadUserNotes,
    saveUserNotes,
    subscribeUserNotes,
} from './userNotesStore';
import {
    captionAtMark,
    getExamMarks,
    subscribeExamMarks,
    type ExamMark,
} from '../../services/examMarksStore';
import {
    taskTrackerService,
    type TaskTrackerEntry,
} from '../../services/taskTrackerService';
import { H18EmptyState } from './H18EmptyState';
import { RegenerateMenu, type RegenerateTarget } from './RegenerateMenu';
import { toastService } from '../../services/toastService';
import {
    retranscribeLecture,
    transcriptRepairHint,
} from '../../services/lectureRetranscribeService';
import {
    missingTranslationCount,
    translateMissingSubtitles,
} from '../../services/lectureTranslationService';
import { confirmService } from '../../services/confirmService';
import s from './H18ReviewPage.module.css';

export interface H18ReviewPageProps {
    courseId: string;
    lectureId: string;
    onBack: () => void;
}

type Lang = 'zh' | 'en' | 'both';
type Group = 'para' | 'sent';
type Tab = 'notes' | 'summary' | 'qa';

function openCloudSettings() {
    window.dispatchEvent(new CustomEvent('classnote-h18-nav-request', {
        detail: { target: { kind: 'profile', tab: 'cloud' } },
    }));
}

function fmtTime(sec: number): string {
    if (!isFinite(sec) || sec < 0) return '00:00';
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s2 = Math.floor(sec % 60);
    const mmss = `${String(m).padStart(2, '0')}:${String(s2).padStart(2, '0')}`;
    // 超過一小時的課堂顯示成 時:分:秒（2:40:14），不要 160:14。
    return h > 0 ? `${h}:${mmss}` : mmss;
}

/** 「11 分 48 秒」這種給人讀的長度。 */
function fmtSpan(sec: number): string {
    const m = Math.floor(sec / 60);
    const s2 = Math.round(sec % 60);
    return m > 0 ? `${m} 分 ${s2} 秒` : `${s2} 秒`;
}

function translationOf(sub: Subtitle) {
    return sub.fine_translation?.trim() || sub.text_zh?.trim();
}

function translatedCaption(sub: Subtitle, lang: Lang) {
    return translationOf(sub) || (
        <>
            {lang === 'zh' && <span>{sub.fine_text || sub.text_en}</span>}
            <span className={s.missingTranslation}>尚無譯文</span>
        </>
    );
}

function fmtSavedTime(ts: number): string {
    const d = new Date(ts);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

function shortDate(iso?: string): string {
    return iso ? calendarDayKey(iso).replace(/-/g, '/') : '';
}

// Para + groupSubsBySections extracted to ./groupSubsBySections (cp75.28).

export default function H18ReviewPage({
    courseId,
    lectureId,
    onBack,
}: H18ReviewPageProps) {
    const [lecture, setLecture] = useState<Lecture | null>(null);
    const [pdfOpenFor, setPdfOpenFor] = useState<string>();
    const { importing, pickPdf, pickedFile } = useLecturePdf(courseId, lectureId, 'review', updated => {
        setLecture(updated);
        setPdfOpenFor(lectureId);
    });
    const [course, setCourse] = useState<Course | null>(null);
    const [subs, setSubs] = useState<Subtitle[]>([]);
    // 錄音完整但字幕不完整（結束時來不及轉完）時，從錄音重新產生字幕。
    const [retranscribe, setRetranscribe] = useState<{ lectureId: string; percent: number } | null>(null);
    // 有英文沒有中文的句子（結束時翻譯來不及、或當時沒開翻譯）：逐句補翻。
    const [retranslate, setRetranslate] = useState<{ lectureId: string; done: number; total: number } | null>(null);
    const [note, setNote] = useState<Note | null>(null);
    const [loading, setLoading] = useState(true);

    // Phase 7 S3c-2 (F1A) — hero ✎ button opens LectureEditDialog. Caller
    // can edit title / date / course_id / keywords. Changing course_id is
    // a "move lecture" (S7) — we redirect to the new course's review URL
    // after the save lands.
    const [editOpen, setEditOpen] = useState(false);
    const [allCourses, setAllCourses] = useState<Course[]>([]);

    const [lang, setLang] = useState<Lang>('zh');
    const [grouping, setGrouping] = useState<Group>('para');
    const [tab, setTab] = useState<Tab>('notes');
    const [editingNotes, setEditingNotes] = useState(false);
    const [notesDraft, setNotesDraft] = useState(() => loadUserNotes(lectureId));
    const [notesSavedAt, setNotesSavedAt] = useState<number | null>(null);
    const [notesDirty, setNotesDirty] = useState(false);
    const notesSaveTimerRef = useRef<number | null>(null);
    const pendingNotesRef = useRef<string | null>(null);

    const [examMarks, setExamMarks] = useState<ExamMark[]>(() =>
        getExamMarks(lectureId),
    );
    const [hasProvider, setHasProvider] = useState<boolean | null>(null);
    useEffect(() => {
        let cancelled = false;
        // The registry only checks saved credentials. Reviewing local notes
        // must never make an inference request or require a network connection.
        void resolveActiveProvider().then((provider) => {
            if (!cancelled) setHasProvider(!!provider);
        }).catch(() => {
            if (!cancelled) setHasProvider(false);
        });
        return () => { cancelled = true; };
    }, [lectureId]);

    // Phase 7 Sprint 2 (S2.4) — subscribe to taskTracker for the
    // streaming summary task that may have been kicked off by the stop
    // pipeline (or by a prior retry click). We track the most recent
    // summarize-task entry for *this* lectureId so the summary tab can
    // show progress / error / retry inline. `null` = no recent task.
    const [summaryTask, setSummaryTask] = useState<TaskTrackerEntry | null>(
        null,
    );

    useEffect(() => {
        setExamMarks(getExamMarks(lectureId));
        const off = subscribeExamMarks(lectureId, (next) =>
            setExamMarks(next),
        );
        return off;
    }, [lectureId]);

    // Subscribe to taskTracker — pick the most-recent summarize task for
    // this lecture (running OR failed). When it transitions to `done`,
    // refetch the note so the new summary text re-renders.
    useEffect(() => {
        const off = taskTrackerService.subscribe((tasks) => {
            // pick the most recent (largest startedAt) summarize task for
            // this lecture, regardless of status — UI needs to see
            // running / failed / done.
            let pick: TaskTrackerEntry | null = null;
            for (const t of tasks) {
                if (t.kind !== 'summarize') continue;
                if (t.lectureId !== lectureId) continue;
                if (!pick || t.startedAt > pick.startedAt) pick = t;
            }
            setSummaryTask((prev) => {
                // On done transition, refetch note so summary tab re-renders.
                if (
                    prev &&
                    prev.status !== 'done' &&
                    pick &&
                    pick.status === 'done' &&
                    pick.id === prev.id
                ) {
                    storageService
                        .getNote(lectureId)
                        .then((n) => setNote(n))
                        .catch(() => {
                            /* swallow — keep previous note */
                        });
                }
                return pick;
            });
        });
        return off;
    }, [lectureId]);

    const [audioOpen, setAudioOpen] = useState(false);
    const [audioSrc, setAudioSrc] = useState<string | null>(null);
    const [audioErr, setAudioErr] = useState<string | null>(null);
    const [currentSec, setCurrentSec] = useState(0);
    const [seekTo, setSeekTo] = useState<{ seconds: number; subtitleId?: string } | null>(null);
    const [autoFollow, setAutoFollow] = useState(true);
    const lastSeek = useRef(seekTo);

    // Phase 7 S1.5 — thin reader of the recording singleton. Lets us
    // overlay an "active recording" badge / "saving…" hint when the
    // singleton's lectureId matches the lecture currently displayed.
    const { state: recState } = useRecordingSession();

    const transcriptRef = useRef<HTMLDivElement | null>(null);

    /* ────────── 3-column resizable splitters ───────── */
    const TOC_MIN = 160;
    const TOC_MAX = 380;
    const RIGHT_MIN = 320;
    const RIGHT_MAX = 560;
    const PANEL_W_KEY = 'classnote-h18-review-panels';

    const [tocWidth, setTocWidth] = useState<number>(220);
    const [rightWidth, setRightWidth] = useState<number>(420);
    const [dragSide, setDragSide] = useState<'toc' | 'right' | null>(null);
    const bodyRef = useRef<HTMLDivElement | null>(null);

    // Load persisted widths
    useEffect(() => {
        try {
            const raw = localStorage.getItem(PANEL_W_KEY);
            if (!raw) return;
            const p = JSON.parse(raw) as { toc?: number; right?: number };
            if (typeof p.toc === 'number') {
                setTocWidth(Math.min(TOC_MAX, Math.max(TOC_MIN, p.toc)));
            }
            if (typeof p.right === 'number') {
                setRightWidth(Math.min(RIGHT_MAX, Math.max(RIGHT_MIN, p.right)));
            }
        } catch {
            /* swallow */
        }
    }, []);

    // Persist widths
    useEffect(() => {
        try {
            localStorage.setItem(
                PANEL_W_KEY,
                JSON.stringify({ toc: tocWidth, right: rightWidth }),
            );
        } catch {
            /* swallow */
        }
    }, [tocWidth, rightWidth]);

    const startSplitterDrag = (
        side: 'toc' | 'right',
        e: React.PointerEvent<HTMLDivElement>,
    ) => {
        if (e.button !== 0) return;
        setDragSide(side);
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
        e.preventDefault();
    };

    const onSplitterMove = (e: React.PointerEvent<HTMLDivElement>) => {
        if (!dragSide || !bodyRef.current) return;
        const rect = bodyRef.current.getBoundingClientRect();
        if (dragSide === 'toc') {
            const next = e.clientX - rect.left;
            setTocWidth(Math.min(TOC_MAX, Math.max(TOC_MIN, next)));
        } else {
            const next = rect.right - e.clientX;
            setRightWidth(Math.min(RIGHT_MAX, Math.max(RIGHT_MIN, next)));
        }
    };

    const endSplitterDrag = (e: React.PointerEvent<HTMLDivElement>) => {
        if (dragSide) {
            setDragSide(null);
            try {
                (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
            } catch {
                /* swallow */
            }
        }
    };

    // Load lecture, course, subs, notes
    useEffect(() => {
        let cancelled = false;
        setLoading(true);
        Promise.all([
            storageService.getLecture(lectureId),
            storageService.getCourse(courseId).catch(() => null),
            storageService.getSubtitles(lectureId).catch(() => []),
            storageService.getNote(lectureId).catch(() => null),
        ])
            .then(([lec, c, ss, n]) => {
                if (cancelled) return;
                setLecture(lec);
                setCourse(c);
                setSubs(ss);
                setNote(n);
            })
            .catch((err) => console.warn('[H18ReviewPage] load failed:', err))
            .finally(() => {
                if (!cancelled) setLoading(false);
            });
        return () => {
            cancelled = true;
        };
    }, [lectureId, courseId]);

    // Phase 7 S3c-2 — fetch all courses lazily when the user opens the
    // edit dialog (avoids the cost on every review-page mount). Refresh
    // when the dialog re-opens so newly added courses show up.
    useEffect(() => {
        if (!editOpen) return;
        let cancelled = false;
        storageService
            .listCourses()
            .then((cs) => {
                if (!cancelled) setAllCourses(cs);
            })
            .catch((err) => {
                console.warn('[H18ReviewPage] listCourses failed:', err);
            });
        return () => {
            cancelled = true;
        };
    }, [editOpen]);

    // Resolve audio source on lecture change
    useEffect(() => {
        let cancelled = false;
        if (!lecture) {
            setAudioSrc(null);
            return;
        }
        // video takes precedence as a playable source
        if (lecture.video_path) {
            try {
                setAudioSrc(convertFileSrc(lecture.video_path));
                setAudioErr(null);
            } catch (err) {
                console.warn('[H18ReviewPage] convertFileSrc(video) failed:', err);
                setAudioErr('影片路徑解析失敗');
            }
            return;
        }
        if (!lecture.audio_path) {
            setAudioSrc(null);
            setAudioErr(null);
            return;
        }
        resolveOrRecoverAudioPath(lecture.id, lecture.audio_path)
            .then((rec) => {
                if (cancelled) return;
                if (rec.resolvedPath) {
                    setAudioSrc(convertFileSrc(rec.resolvedPath));
                    setAudioErr(null);
                } else {
                    setAudioSrc(null);
                    setAudioErr('音訊檔不存在或路徑遺失');
                }
            })
            .catch((err) => {
                console.warn('[H18ReviewPage] resolveOrRecoverAudioPath failed:', err);
                if (!cancelled) {
                    setAudioSrc(null);
                    setAudioErr('音訊載入失敗');
                }
            });
        return () => {
            cancelled = true;
        };
    }, [lecture]);

    const persistPendingNotes = useCallback(() => {
        if (notesSaveTimerRef.current !== null) {
            window.clearTimeout(notesSaveTimerRef.current);
            notesSaveTimerRef.current = null;
        }
        if (pendingNotesRef.current === null) return false;
        saveUserNotes(lectureId, pendingNotesRef.current);
        pendingNotesRef.current = null;
        return true;
    }, [lectureId]);

    // Load user notes (free-form) for this lecture + sync with floating
    // notes window edits made on the recording page.
    useEffect(() => {
        const cur = loadUserNotes(lectureId);
        setTab('notes');
        setAudioOpen(false);
        setSeekTo(null);
        setCurrentSec(0);
        setEditingNotes(false);
        setNotesDraft(cur);
        setNotesSavedAt(null);
        setNotesDirty(false);
        const off = subscribeUserNotes(lectureId, () => {
            const next = loadUserNotes(lectureId);
            setNotesDraft((d) => (d === next ? d : next));
        });
        return () => {
            off();
            // Unmounting on a shortcut or navigation may skip textarea blur.
            persistPendingNotes();
        };
    }, [lectureId, persistPendingNotes]);

    const flushNotesSave = () => {
        if (persistPendingNotes()) {
            setNotesSavedAt(Date.now());
            setNotesDirty(false);
        }
    };

    const handleNotesChange = (next: string) => {
        setNotesDraft(next);
        setNotesDirty(true);
        pendingNotesRef.current = next;
        if (notesSaveTimerRef.current !== null) {
            window.clearTimeout(notesSaveTimerRef.current);
        }
        notesSaveTimerRef.current = window.setTimeout(flushNotesSave, 500);
    };

    // cp75.31 — granular regenerate. Defaults to ['all'] for retry path.
    const handleRegenerateSummary = (
        targets: RegenerateTarget[] = ['all'],
    ) => {
        if (!hasProvider || subs.length === 0) return;
        taskTrackerService.getActive().forEach((t) => {
            if (t.kind === 'summarize' && t.lectureId === lectureId) {
                taskTrackerService.cancel(t.id);
            }
        });
        const labelByTarget = (() => {
            if (targets.includes('all')) return '重新生成摘要';
            if (targets.length === 1 && targets[0] === 'summary')
                return '重新生成摘要';
            if (targets.length === 1 && targets[0] === 'sections')
                return '重新生成章節';
            if (targets.length === 1 && targets[0] === 'qa')
                return '重新生成 Q&A';
            return '重新生成摘要';
        })();
        const newTaskId = taskTrackerService.start({
            kind: 'summarize',
            label: labelByTarget,
            lectureId,
        });
        void runSummary(newTaskId, lectureId, lecture?.title, targets);
    };

    // Phase 7 Sprint 2 (S2.6) — retry button on failed task.
    // Cancels the existing failed task (so the tasks tray drops it) and
    // starts a fresh summarize task using the same inline runner.
    const handleRetrySummary = () => {
        if (!hasProvider || !summaryTask) return;
        taskTrackerService.cancel(summaryTask.id);
        const newTaskId = taskTrackerService.start({
            kind: 'summarize',
            label: '重試摘要',
            lectureId,
        });
        void runSummary(newTaskId, lectureId, lecture?.title);
    };


    // Phase 7 S3c-2 (F1A + S7) — submit edits from LectureEditDialog.
    // Caller (the dialog) closes itself after the promise resolves. We
    // re-fetch the lecture to refresh the hero / breadcrumb. If the user
    // changed `course_id`, that's a "move lecture" — go back so the
    // breadcrumb (which still points at the old course) doesn't lie.
    const handleEditSubmit = async (updates: {
        title: string;
        date: string;
        course_id: string;
        keywords: string[];
    }) => {
        if (!lecture) return;
        const movedToNewCourse = updates.course_id !== lecture.course_id;
        const next: Lecture = {
            ...lecture,
            title: updates.title,
            date: updates.date,
            course_id: updates.course_id,
            keywords: updates.keywords.join(', '),
            updated_at: new Date().toISOString(),
        };
        await storageService.saveLecture(next);
        if (movedToNewCourse) {
            // Lecture moved; go back so the breadcrumb (which still
            // points at the old course) doesn't lie. The user can then
            // open the new course from rail to verify.
            onBack();
            return;
        }
        // Same course — just refresh the local lecture so hero updates.
        try {
            const refreshed = await storageService.getLecture(lectureId);
            if (refreshed) setLecture(refreshed);
        } catch (err) {
            console.warn('[H18ReviewPage] refresh after edit failed:', err);
        }
    };

    const handleSeedFromAi = () => {
        if (note) handleNotesChange(renderNoteAsMarkdown(note));
    };

    const paragraphs = useMemo(
        () => groupSubsBySections(subs, note?.sections || []),
        [subs, note?.sections],
    );

    const sortedSubs = useMemo(
        () => [...subs].sort((a, b) => a.timestamp - b.timestamp),
        [subs],
    );
    const activeSubId = useMemo(() => {
        if (!audioSrc && seekTo?.subtitleId) return seekTo.subtitleId;
        let current: Subtitle | undefined;
        for (const sub of sortedSubs) {
            if (sub.timestamp > currentSec) break;
            current = sub;
        }
        return current?.id ?? (seekTo && !audioSrc ? sortedSubs[0]?.id : undefined);
    }, [sortedSubs, currentSec, audioSrc, seekTo]);

    // An explicit jump must work even when automatic following is off,
    // including a second click on an already highlighted timestamp.
    useEffect(() => {
        const manual = seekTo && seekTo !== lastSeek.current;
        lastSeek.current = seekTo;
        if ((!autoFollow && !manual) || !activeSubId) return;
        transcriptRef.current?.querySelector<HTMLElement>('[data-sub-id][aria-current="true"]')
            ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, [activeSubId, autoFollow, seekTo, lang, grouping, pdfOpenFor]);

    if (loading) {
        return (
            <div className={s.page}>
                <div className={s.notFound}>載入中…</div>
            </div>
        );
    }
    if (!lecture) {
        return (
            <div className={s.page}>
                <div className={s.notFound}>
                    找不到這堂課（可能被刪除）。
                    <br />
                    <button onClick={onBack} className={s.crumbBack} style={{ marginTop: 12 }}>
                        ← 返回
                    </button>
                </div>
            </div>
        );
    }

    // Drafts use the recording controls without starting the microphone.
    if (lecture.status === 'draft' || lecture.status === 'recording') {
        return (
            <H18RecordingPage
                courseId={courseId}
                lectureId={lectureId}
                onBack={onBack}
            />
        );
    }

    const courseAccent = courseColor(courseId);
    const sectionsForToc = note?.sections || [];

    const qaLabel = `Q&A · ${note?.qa_records?.length ?? 0} 題／${examMarks.length} 考點`;

    const pdfPath = lecture.id === lectureId ? lecture.pdf_path : undefined;
    const showPdf = !!pdfPath && (pdfOpenFor === lectureId || subs.length === 0);
    const canSeek = !!audioSrc || subs.length > 0;
    const startSeek = (sec: number, subtitleId?: string) => {
        if (subs.length > 0) setPdfOpenFor(undefined);
        setCurrentSec(sec);
        setSeekTo({ seconds: sec, subtitleId });
        if (audioSrc && !audioOpen) setAudioOpen(true);
    };
    const jumpToSection = (section: Section) => {
        const first = paragraphs.find(p => p.section === section)?.items[0];
        startSeek(section.timestamp, first?.id);
    };

    // Phase 7 S1.5 — recording-singleton overlays for this lecture.
    const recMatchesLecture = recState.lectureId === lecture.id;
    const showActiveRecBadge =
        recMatchesLecture &&
        (recState.status === 'recording' || recState.status === 'paused');
    const showStopProgressHint =
        (recMatchesLecture && recState.status === 'stopping') ||
        lecture.status === 'stopping';

    // Phase 7 S2.4 — derived from the live summarize task entry.
    const summaryTaskRunning =
        summaryTask?.status === 'running' || summaryTask?.status === 'queued';
    const showSummaryError = hasProvider && summaryTask?.status === 'failed';
    const summaryProgressPct = Math.max(
        0,
        Math.min(100, Math.round((summaryTask?.progress ?? 0) * 100)),
    );

    // Phase 7 S2.10 — show the failed-finalize banner when the lecture
    // row itself was persisted with `status='failed'` (stop pipeline
    // crashed mid-way). Independent of the recording singleton's state.
    const showFailedBanner = lecture.status === 'failed';
    const copyPath = lecture.audio_path ? null : savedElsewhere(lecture.id);

    return (
        <div className={s.page}>
            {/* Phase 7 S1.5 · Goal B — RecoveryHintBanner self-gates on
                localStorage `_recovery:<lectureId>`; when no flag is
                present it renders nothing. */}
            <RecoveryHintBanner lectureId={lecture.id} />
            <div className={s.hero}>
                {showActiveRecBadge && (
                    <div
                        role="status"
                        aria-live="polite"
                        style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: 8,
                            padding: '6px 12px',
                            marginBottom: 10,
                            borderRadius: 6,
                            border: '1px solid var(--h18-hot, #d23)',
                            background: 'var(--h18-hot-bg, rgba(221,51,51,0.08))',
                            color: 'var(--h18-hot, #d23)',
                            fontSize: 11,
                            fontFamily: 'var(--h18-font-mono)',
                            letterSpacing: '0.06em',
                            fontWeight: 700,
                        }}
                    >
                        <span aria-hidden style={{ fontSize: 9 }}>●</span>
                        {recState.status === 'paused' ? '錄音已暫停' : '錄音中'}
                        {' · '}
                        {fmtElapsed(recState.elapsed)}
                        <span style={{ flex: 1 }} />
                        <span style={{ opacity: 0.8 }}>切到錄音頁繼續 ↗</span>
                    </div>
                )}
                {showStopProgressHint && (
                    <div
                        role="status"
                        aria-live="polite"
                        style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: 8,
                            padding: '6px 12px',
                            marginBottom: 10,
                            borderRadius: 6,
                            border: '1px dashed var(--h18-border)',
                            background: 'var(--h18-surface-alt, var(--h18-surface))',
                            color: 'var(--h18-text-mid)',
                            fontSize: 11,
                            fontFamily: 'var(--h18-font-mono)',
                            letterSpacing: '0.06em',
                        }}
                    >
                        <span aria-hidden>⟳</span>
                        {recMatchesLecture && recState.status === 'stopping'
                            ? '正在儲存課堂…'
                            : '這堂課尚未確認儲存完成，請檢查錄音和字幕。'}
                    </div>
                )}
                {/* Phase 7 S2.10 — lecture.status='failed' banner.
                    Stop pipeline crashed; audio + subtitles best-effort
                    preserved but summary / index may need a manual retry. */}
                {showFailedBanner && (
                    <div
                        role="alert"
                        style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: 8,
                            padding: 'var(--h18-space-3) var(--h18-space-5)',
                            marginBottom: 'var(--h18-space-5, 12px)',
                            borderRadius: 'var(--h18-radius-md, 6px)',
                            background: 'var(--h18-hot-bg)',
                            borderLeft: '3px solid var(--h18-hot)',
                            color: 'var(--h18-hot)',
                            fontSize: 12,
                        }}
                    >
                        <span style={{ flex: 1 }}>
                            ⚠ 此堂課儲存時發生錯誤。請檢查現有的錄音和字幕，部分內容可能缺失。
                        </span>
                        {hasProvider && subs.length > 0 && !summaryTaskRunning && (
                            <button
                                type="button"
                                onClick={() => handleRegenerateSummary(['summary'])}
                                className={s.editBtn}
                            >
                                重新生成摘要
                            </button>
                        )}
                    </div>
                )}
                {copyPath && (
                    <div role="note" className={s.copyNote}>
                        這堂課的錄音另存在 {copyPath}，所以這裡不能回放。
                    </div>
                )}
                <div className={s.heroTopRow}>
                    <div className={s.crumb}>
                        <button
                            onClick={onBack}
                            className={s.crumbBack}
                            title={course?.title ? `返回 ${course.title}` : '返回課程'}
                        >
                            ← {course?.title || '返回課程'}
                        </button>
                        <span className={s.crumbDivider}>/</span>
                        <span className={s.crumbCourse}>{lecture.title}</span>
                    </div>
                    <span className={s.crumbExtra}>
                        {[
                            shortDate(lecture.date),
                            lecture.duration > 0
                                ? lecture.duration < 60
                                    ? `${lecture.duration} 秒`
                                    : `${Math.round(lecture.duration / 60)} 分鐘`
                                : null,
                            subs.length > 0 ? `${subs.length} 句字幕` : null,
                            note?.summary ? '已摘要' : null,
                        ]
                            .filter(Boolean)
                            .join(' · ')}
                    </span>
                    <button
                        type="button"
                        onClick={() => {
                            if (!audioOpen) {
                                // Restore the playhead without overriding the student's scroll position.
                                lastSeek.current = { seconds: currentSec };
                                setSeekTo(lastSeek.current);
                            }
                            setAudioOpen(!audioOpen);
                        }}
                        aria-expanded={audioOpen && !!audioSrc}
                        disabled={!audioSrc}
                        title={
                            audioErr ||
                            (audioSrc ? (audioOpen ? '關閉播放器' : '展開播放器') : '無音訊檔')
                        }
                        className={`${s.audioToggle} ${audioOpen ? s.audioToggleActive : ''}`}
                    >
                        {audioSrc ? (audioOpen ? '關閉播放器' : '展開播放器') : '無音訊'}
                    </button>
                    {hasProvider === false && subs.length > 0 ? (
                        <button
                            type="button"
                            onClick={openCloudSettings}
                            className={s.cloudSetup}
                            title="選擇用來整理逐字稿的 AI 服務"
                        >
                            ✦ 設定 AI 服務
                        </button>
                    ) : (
                        <RegenerateMenu
                            onRegenerate={handleRegenerateSummary}
                            disabled={!hasProvider || subs.length === 0}
                            running={summaryTaskRunning}
                            hasExistingSummary={!!note?.summary}
                        />
                    )}
                </div>
                <div className={s.heroTitleRow}>
                    <h1 className={s.heroTitle}>{lecture.title}</h1>
                    {/* Phase 7 S3c-2 (F1A + S8) — open LectureEditDialog */}
                    <button
                        type="button"
                        className={s.heroEditBtn}
                        disabled={importing}
                        onClick={() => setEditOpen(true)}
                        aria-label="編輯課堂"
                        title="編輯課堂（標題 / 日期 / 課程 / 關鍵字）"
                    >
                        ✎
                    </button>
                </div>
                <div className={s.heroMeta}>
                    {[
                        lecture.keywords ? `關鍵字：${lecture.keywords}` : null,
                        lecture.audio_path ? '🎙 音訊' : null,
                        lecture.video_path ? '🎬 影片' : null,
                    ]
                        .filter(Boolean)
                        .join(' · ')}
                    {pdfPath && subs.length > 0 && (
                        <button
                            type="button"
                            className={s.cloudSetup}
                            onClick={() => setPdfOpenFor(showPdf ? undefined : lectureId)}
                        >
                            {showPdf ? '返回逐字稿' : '閱讀 PDF'}
                        </button>
                    )}
                    {lecture.status === 'completed' && (subs.length > 0 || pdfPath) && (
                        <button
                            type="button"
                            className={s.cloudSetup}
                            onClick={() => void pickPdf()}
                            disabled={importing || editOpen}
                        >
                            {importing ? '匯入中…' : pdfPath ? '更換教材' : '匯入 PDF 教材'}
                        </button>
                    )}
                </div>
            </div>

            <div
                ref={bodyRef}
                className={s.body}
                style={
                    {
                        '--toc-w': `${tocWidth}px`,
                        '--right-w': `${rightWidth}px`,
                        cursor: dragSide ? 'col-resize' : undefined,
                    } as React.CSSProperties
                }
            >
                {/* TOC */}
                <div className={s.toc}>
                    <div className={s.tocHead}>章節 · {sectionsForToc.length}</div>
                    {sectionsForToc.length === 0 ? (
                        <div className={s.tocEmpty}>
                            {summaryTaskRunning
                                ? '正在整理逐字稿…'
                                : subs.length > 0 && audioSrc
                                  ? '尚未分章。點選逐字稿的時間即可跳到該段錄音。'
                                  : '這堂課還沒有章節。'}
                        </div>
                    ) : (
                        sectionsForToc.map((sec, i) => {
                            const isActive =
                                paragraphs.find(
                                    (p) =>
                                        p.section?.timestamp === sec.timestamp &&
                                        p.items.some((it) => it.id === activeSubId),
                                ) != null;
                            return (
                                <button
                                    key={`${sec.timestamp}-${i}`}
                                    type="button"
                                    onClick={() => jumpToSection(sec)}
                                    disabled={!canSeek}
                                    className={`${s.tocRow} ${isActive ? s.tocRowActive : ''}`}
                                    title={sec.title}
                                >
                                    <div className={s.tocTime}>{fmtTime(sec.timestamp)}</div>
                                    <div className={s.tocTitle}>{sec.title}</div>
                                </button>
                            );
                        })
                    )}
                </div>

                {/* TOC ↔ Transcript splitter */}
                <div
                    className={`${s.splitter} ${dragSide === 'toc' ? s.splitterActive : ''}`}
                    onPointerDown={(e) => startSplitterDrag('toc', e)}
                    onPointerMove={onSplitterMove}
                    onPointerUp={endSplitterDrag}
                    onPointerCancel={endSplitterDrag}
                    role="separator"
                    aria-orientation="vertical"
                    aria-label="調整章節欄寬度"
                />

                {/* Transcript */}
                {showPdf && pdfPath ? (
                    <div className={s.pdfPane}>
                        <LecturePdf
                            key={`${lectureId}:${pdfPath}`}
                            lectureId={lectureId}
                            path={pdfPath}
                            data={pickedFile?.path === pdfPath ? pickedFile.data : undefined}
                        />
                    </div>
                ) : (
                <div className={s.transcript} ref={transcriptRef}>
                    {(() => {
                        const busy = retranscribe?.lectureId === lectureId;
                        const hint = transcriptRepairHint(lectureId, lecture.duration, subs, !!lecture.audio_path);
                        if (!busy && !hint) return null;
                        const run = async () => {
                            // 整堂重轉會換掉所有字幕，先講清楚再做。
                            const ok = await confirmService.ask({
                                title: '用錄音重新產生整堂字幕？',
                                message:
                                    '會把這堂課的錄音從頭再辨識一次，用新的字幕換掉現在的字幕。\n' +
                                    '手動改過的字幕和精修過的內容會被換掉。\n' +
                                    '錄音本身不會動；全部轉完才會更換，中途失敗或取消，現在的字幕都會保留。',
                                confirmLabel: '重新產生字幕',
                                cancelLabel: '先不要',
                            });
                            if (!ok) return;
                            setRetranscribe({ lectureId, percent: 0 });
                            try {
                                const result = await retranscribeLecture(lectureId, (p) =>
                                    setRetranscribe({ lectureId, percent: Math.floor(p.fraction * 100) }),
                                );
                                const fresh = await storageService.getSubtitles(lectureId);
                                setSubs(fresh);
                                toastService.success('字幕已補上', `這堂課現在有 ${result.segmentCount} 句字幕。`);
                            } catch (err) {
                                toastService.error(
                                    '沒有補上字幕',
                                    `${err instanceof Error ? err.message : String(err)} 原本的字幕沒有更動。`,
                                );
                            } finally {
                                setRetranscribe(null);
                            }
                        };
                        return (
                            <div className={s.tailNotice} role="status">
                                <span className={s.tailNoticeText}>
                                    {busy
                                        ? `正在從錄音重新產生字幕… ${retranscribe?.percent ?? 0}%（完成前原本的字幕不會動）`
                                        : subs.length === 0
                                          ? '這堂課有錄音，但還沒有字幕。'
                                          : hint?.kind === 'tail'
                                            ? `錄音的最後 ${fmtSpan(hint.missingSec)}沒有字幕（當時來不及轉完）。錄音是完整的。`
                                            : '這堂課結束錄音時字幕沒有轉完，最後幾句可能沒有字幕。錄音是完整的。'}
                                </span>
                                <button
                                    type="button"
                                    className={s.tailNoticeBtn}
                                    disabled={busy}
                                    onClick={() => void run()}
                                >
                                    {busy ? '處理中…' : '補上字幕'}
                                </button>
                            </div>
                        );
                    })()}
                    {(() => {
                        const busy = retranslate?.lectureId === lectureId;
                        const missing = missingTranslationCount(subs);
                        // 只看英文的人不需要這個提示；正在重轉字幕時也先不提。
                        if (lang === 'en' || retranscribe?.lectureId === lectureId) return null;
                        if (!busy && missing === 0) return null;
                        const run = async () => {
                            setRetranslate({ lectureId, done: 0, total: missing });
                            try {
                                const result = await translateMissingSubtitles(lectureId, (done, total) =>
                                    setRetranslate({ lectureId, done, total }),
                                );
                                const fresh = await storageService.getSubtitles(lectureId);
                                setSubs(fresh);
                                if (result.failed > 0) {
                                    toastService.warning(
                                        `補上了 ${result.translated} 句譯文`,
                                        `還有 ${result.failed} 句沒翻成功，可以再按一次。`,
                                    );
                                } else {
                                    toastService.success(
                                        '譯文已補上',
                                        `補了 ${result.translated} 句。` +
                                            (result.keptExisting > 0
                                                ? `另有 ${result.keptExisting} 句你已經自己填了譯文，沒有更動。`
                                                : ''),
                                    );
                                }
                            } catch (err) {
                                toastService.error(
                                    '沒有補上譯文',
                                    err instanceof Error ? err.message : String(err),
                                );
                            } finally {
                                setRetranslate(null);
                            }
                        };
                        return (
                            <div className={s.tailNotice} role="status">
                                <span className={s.tailNoticeText}>
                                    {busy
                                        ? `正在補上譯文… ${retranslate?.done ?? 0}／${retranslate?.total ?? missing} 句`
                                        : missing === subs.length
                                          ? '這堂課的字幕還沒有中文翻譯。'
                                          : `有 ${missing} 句字幕還沒有中文翻譯。`}
                                </span>
                                <button
                                    type="button"
                                    className={s.tailNoticeBtn}
                                    disabled={busy}
                                    onClick={() => void run()}
                                >
                                    {busy ? '處理中…' : '補上譯文'}
                                </button>
                            </div>
                        );
                    })()}
                    {subs.length > 0 && <div className={s.transcriptControls}>
                        <span className={s.transcriptHead}>
                            完整逐字稿 · {paragraphs.length} 段 · {subs.length} 句
                        </span>
                        <div style={{ flex: 1 }} />

                        <div className={s.toggleRow}>
                            {(['both', 'zh', 'en'] as const).map((k) => (
                                <button
                                    key={k}
                                    onClick={() => setLang(k)}
                                    className={`${s.toggleBtn} ${lang === k ? s.toggleBtnActive : ''}`}
                                >
                                    {k === 'both' ? '雙語' : k === 'zh' ? '中' : 'EN'}
                                </button>
                            ))}
                        </div>

                        <div className={s.toggleRow}>
                            {(['para', 'sent'] as const).map((k) => (
                                <button
                                    key={k}
                                    onClick={() => setGrouping(k)}
                                    title={
                                        k === 'para' ? '按章節分段（易讀）' : '每句帶時間戳'
                                    }
                                    className={`${s.toggleBtn} ${grouping === k ? s.toggleBtnActive : ''}`}
                                >
                                    {k === 'para' ? '段落' : '逐句'}
                                </button>
                            ))}
                        </div>

                        {audioSrc ? <button
                            type="button"
                            onClick={() => setAutoFollow((v) => !v)}
                            aria-pressed={autoFollow}
                            className={`${s.followBtn} ${autoFollow ? s.followBtnActive : ''}`}
                            title="播放時自動捲到當前字幕"
                        >
                            {autoFollow ? '◉' : '○'} 自動跟隨
                        </button> : (
                            <span className={s.transcriptHint}>無原始錄音，點時間可定位逐字稿。</span>
                        )}
                    </div>}

                    {subs.length === 0 ? (
                        <div className={s.transcriptEmpty}>
                            <H18EmptyState
                                icon={<FileText size={24} />}
                                heading="這堂課還沒有逐字稿"
                                description={lecture.status === 'completed'
                                    ? '可以連結 PDF 教材，或在「筆記」記下課堂重點。'
                                    : '請先確認錄音已儲存。'}
                                cta={lecture.status === 'completed' && !importing && !editOpen ? {
                                    label: '匯入 PDF 教材',
                                    onClick: () => void pickPdf(),
                                    variant: 'primary',
                                } : undefined}
                            />
                        </div>
                    ) : grouping === 'para' ? (
                        paragraphs.map((p, i) => (
                            <div key={i} className={s.para}>
                                <div className={s.paraHead}>
                                    <button
                                        type="button"
                                        className={s.paraTime}
                                        onClick={() =>
                                            startSeek(p.section?.timestamp ?? p.items[0]?.timestamp ?? 0, p.items[0]?.id)
                                        }
                                        style={{ color: courseAccent }}
                                    >
                                        {fmtTime(p.section?.timestamp ?? p.items[0]?.timestamp ?? 0)}
                                    </button>
                                    <span className={s.paraTitle}>
                                        {p.section?.title || '未分章節'}
                                    </span>
                                    <span className={s.paraCount}>{p.items.length} 句</span>
                                </div>
                                {lang === 'both' && !p.items.some(translationOf) ? (
                                    <span className={s.missingTranslation}>尚無譯文</span>
                                ) : lang !== 'en' && (
                                    <div className={s.paraZh}>
                                        {p.items.map((it) => (
                                            <span
                                                key={`zh-${it.id}`}
                                                data-sub-id={it.id}
                                                aria-current={it.id === activeSubId && (lang === 'zh' || !!translationOf(it))}
                                                className={
                                                    it.id === activeSubId ? s.paraSubActive : ''
                                                }
                                            >
                                                {translatedCaption(it, lang)}{' '}
                                            </span>
                                        ))}
                                    </div>
                                )}
                                {(lang === 'both' || lang === 'en') && (
                                    <div
                                        className={
                                            lang === 'en' ? s.paraEnSole : s.paraEn
                                        }
                                    >
                                        {p.items.map((it) => (
                                            <span
                                                key={`en-${it.id}`}
                                                data-sub-id={it.id}
                                                aria-current={it.id === activeSubId && (lang === 'en' || !translationOf(it))}
                                                className={
                                                    it.id === activeSubId ? s.paraSubActive : ''
                                                }
                                            >
                                                {it.fine_text || it.text_en}{' '}
                                            </span>
                                        ))}
                                    </div>
                                )}
                            </div>
                        ))
                    ) : (
                        sortedSubs.map((sub) => (
                            <div
                                key={sub.id}
                                data-sub-id={sub.id}
                                aria-current={sub.id === activeSubId}
                                onClick={() => startSeek(sub.timestamp, sub.id)}
                                className={`${s.sent} ${sub.id === activeSubId ? s.sentActive : ''}`}
                            >
                                <div className={s.sentHead}>
                                    <span className={s.sentTime}>{fmtTime(sub.timestamp)}</span>
                                </div>
                                {lang !== 'en' && (
                                    <div className={s.sentZh}>{translatedCaption(sub, lang)}</div>
                                )}
                                {lang !== 'zh' && (
                                    <div className={s.sentEn}>{sub.fine_text || sub.text_en}</div>
                                )}
                            </div>
                        ))
                    )}
                </div>
                )}

                {/* Transcript ↔ Right splitter */}
                <div
                    className={`${s.splitter} ${dragSide === 'right' ? s.splitterActive : ''}`}
                    onPointerDown={(e) => startSplitterDrag('right', e)}
                    onPointerMove={onSplitterMove}
                    onPointerUp={endSplitterDrag}
                    onPointerCancel={endSplitterDrag}
                    role="separator"
                    aria-orientation="vertical"
                    aria-label="調整側邊欄寬度"
                />

                {/* Right tabs */}
                <div className={s.right}>
                    {/* Course context strip — instructor / TA / location / grading */}
                    {course && (
                        <CourseContextStrip course={course} />
                    )}

                    <div className={s.tabRow}>
                        {(
                            [
                                { k: 'notes' as const, label: '筆記' },
                                { k: 'summary' as const, label: 'AI 摘要' },
                                { k: 'qa' as const, label: qaLabel },
                            ] as const
                        ).map((o) => (
                            <button
                                key={o.k}
                                type="button"
                                aria-pressed={tab === o.k}
                                onClick={() => setTab(o.k)}
                                className={`${s.tabBtn} ${tab === o.k ? s.tabBtnActive : ''}`}
                            >
                                {o.label}
                            </button>
                        ))}
                    </div>

                    {tab === 'notes' && (
                        <div className={s.tabPane}>
                            <div className={s.tabHead}>
                                <span className={s.tabHeadEyebrow}>
                                    我的筆記
                                    <span className={s.tabHeadStatus}>
                                        {notesDirty
                                            ? ' · 編輯中…'
                                            : notesSavedAt
                                              ? ` · 已儲存 ${fmtSavedTime(notesSavedAt)}`
                                              : notesDraft.length > 0
                                                ? ' · 已儲存'
                                                : ' · 空白'}
                                    </span>
                                </span>
                                <button
                                    type="button"
                                    onClick={() => {
                                        if (editingNotes) flushNotesSave();
                                        setEditingNotes((v) => !v);
                                    }}
                                    className={s.editBtn}
                                >
                                    {editingNotes ? '✓ 完成' : '✎ 編輯'}
                                </button>
                            </div>
                            {editingNotes ? (
                                <textarea
                                    value={notesDraft}
                                    onChange={(e) => handleNotesChange(e.target.value)}
                                    onBlur={flushNotesSave}
                                    aria-label="我的筆記"
                                    placeholder="寫下重點、公式或疑問…"
                                    className={s.notesEdit}
                                    spellCheck={false}
                                />
                            ) : notesDraft.trim().length > 0 ? (
                                <div className={s.notesUserView}>{notesDraft}</div>
                            ) : note && note.sections.length > 0 ? (
                                <>
                                    <div className={s.notesSeedBar}>
                                        還沒有手寫筆記 — 可以從 AI 章節為起點：
                                        <button
                                            type="button"
                                            onClick={handleSeedFromAi}
                                            className={s.editBtn}
                                            style={{ marginLeft: 'auto' }}
                                        >
                                            從 AI 摘要載入
                                        </button>
                                    </div>
                                    <div className={s.notesView}>
                                        {note.sections.map((sec, i) => (
                                            <div key={i} className={s.section}>
                                                <h3 className={s.sectionTitle}>
                                                    <span>{sec.title}</span>
                                                    <button
                                                        type="button"
                                                        className={s.sectionTime}
                                                        onClick={() => jumpToSection(sec)}
                                                        disabled={!canSeek}
                                                    >
                                                        {fmtTime(sec.timestamp)}
                                                    </button>
                                                </h3>
                                                {sec.bullets && sec.bullets.length > 0 && (
                                                    <ul className={s.sectionBullets}>
                                                        {sec.bullets.map((b, j) => (
                                                            <li key={j} className={s.sectionBullet}>
                                                                {b}
                                                            </li>
                                                        ))}
                                                    </ul>
                                                )}
                                                <div className={s.sectionContent}>{sec.content}</div>
                                            </div>
                                        ))}
                                    </div>
                                </>
                            ) : (
                                <div className={s.tabEmpty}>
                                    按「編輯」開始寫筆記。內容會自動儲存在這台電腦。
                                </div>
                            )}
                        </div>
                    )}

                    {tab === 'summary' && (
                        <div className={s.tabPane}>
                            <div className={s.tabHead}>
                                <span className={s.tabHeadEyebrow}>
                                    課堂摘要
                                    {summaryTaskRunning && (
                                        <span className={s.tabHeadStatus}>
                                            {' · 生成中…'}
                                        </span>
                                    )}
                                </span>
                                {/* cp75.31 — button moved to page header. */}
                            </div>
                            {/* Phase 7 S2.4 — streaming progress hint when
                                a summarize task is active for this lecture. */}
                            {summaryTaskRunning && (
                                <div
                                    role="status"
                                    aria-live="polite"
                                    style={{
                                        padding: '8px 10px',
                                        margin: '8px 0',
                                        borderRadius: 6,
                                        border: '1px dashed var(--h18-border)',
                                        background:
                                            'var(--h18-surface-alt, var(--h18-surface))',
                                        color: 'var(--h18-text-mid)',
                                        fontSize: 11,
                                        display: 'flex',
                                        flexDirection: 'column',
                                        gap: 6,
                                    }}
                                >
                                    <span>
                                        ✦ 摘要生成中 · 約 {summaryProgressPct}%
                                    </span>
                                    <div
                                        aria-hidden
                                        style={{
                                            height: 3,
                                            borderRadius: 2,
                                            background: 'var(--h18-border-soft)',
                                            overflow: 'hidden',
                                        }}
                                    >
                                        <div
                                            style={{
                                                width: `${summaryProgressPct}%`,
                                                height: '100%',
                                                background: 'var(--h18-accent)',
                                                transition: 'width 200ms linear',
                                            }}
                                        />
                                    </div>
                                </div>
                            )}
                            {/* Phase 7 S2.6 — failed task → red banner +
                                retry button. */}
                            {showSummaryError && (
                                <div
                                    role="alert"
                                    style={{
                                        padding: '8px 10px',
                                        margin: '8px 0',
                                        borderRadius: 6,
                                        border: '1px solid var(--h18-hot)',
                                        background: 'var(--h18-hot-bg)',
                                        color: 'var(--h18-hot)',
                                        fontSize: 11,
                                        display: 'flex',
                                        alignItems: 'center',
                                        gap: 8,
                                    }}
                                >
                                    <span style={{ flex: 1 }}>
                                        ✦ 摘要生成失敗：
                                        {summaryTask.error || '請稍後再試。'}
                                    </span>
                                    <button
                                        type="button"
                                        onClick={handleRetrySummary}
                                        className={s.editBtn}
                                    >
                                        重試
                                    </button>
                                </div>
                            )}
                            {note?.summary ? (
                                <div className={s.summaryBox}>
                                    <ReactMarkdown
                                        remarkPlugins={[remarkGfm]}
                                        rehypePlugins={[rehypeSanitize]}
                                    >
                                        {note.summary}
                                    </ReactMarkdown>
                                </div>
                            ) : summaryTaskRunning || showSummaryError ? null : (
                                <div className={s.tabEmpty}>
                                    {subs.length === 0
                                        ? '有逐字稿後，就能生成課堂摘要。'
                                        : hasProvider === false
                                          ? '如需摘要，請按右上角「設定 AI 服務」。生成摘要時，逐字稿會傳送給你選擇的服務。'
                                          : hasProvider
                                            ? '按右上角「生成摘要」，從逐字稿整理課堂重點。'
                                            : '正在讀取設定…'}
                                </div>
                            )}
                        </div>
                    )}

                    {tab === 'qa' && (
                        <div className={s.tabPane}>
                            <div className={s.tabHead}>
                                <span className={s.tabHeadEyebrow}>
                                    {qaLabel}
                                </span>
                            </div>

                            {examMarks.length > 0 && (
                                <>
                                    <div
                                        style={{
                                            fontSize: 11,
                                            fontWeight: 600,
                                            letterSpacing: '0.06em',
                                            color: 'var(--h18-text-dim)',
                                            margin: '8px 0 6px',
                                            textTransform: 'uppercase',
                                        }}
                                    >
                                        ⚑ 錄音時標記的考點 · {examMarks.length}
                                    </div>
                                    {examMarks.map((m) => {
                                        const caption = captionAtMark(m, subs);
                                        const text = m.text || (caption && (
                                            (lang === 'zh' && translationOf(caption)) ||
                                            caption.fine_text || caption.text_en));
                                        return (
                                        <button
                                            key={`${m.elapsedSec}-${m.markedAtMs}`}
                                            type="button"
                                            onClick={() => startSeek(m.elapsedSec)}
                                            disabled={!canSeek}
                                            className={s.qaRow}
                                            style={{
                                                textAlign: 'left',
                                                width: '100%',
                                                cursor: canSeek ? 'pointer' : 'default',
                                                background: 'transparent',
                                                border: '1px dashed var(--h18-border-soft)',
                                            }}
                                            title="跳到這個時間點"
                                        >
                                            <div className={s.qaQuestion}>
                                                ⚑ {fmtTime(m.elapsedSec)}
                                                {m.label ? ` · ${m.label}` : ''}
                                            </div>
                                            {text && (
                                                <div
                                                    className={s.qaAnswer}
                                                    style={{ color: 'var(--h18-text-mid)' }}
                                                >
                                                    {text}
                                                </div>
                                            )}
                                        </button>
                                        );
                                    })}
                                </>
                            )}

                            {note?.qa_records && note.qa_records.length > 0 ? (
                                <>
                                    {examMarks.length > 0 && (
                                        <div
                                            style={{
                                                fontSize: 11,
                                                fontWeight: 600,
                                                letterSpacing: '0.06em',
                                                color: 'var(--h18-text-dim)',
                                                margin: '12px 0 6px',
                                                textTransform: 'uppercase',
                                            }}
                                        >
                                            AI 整理的 Q&A · {note.qa_records.length}
                                        </div>
                                    )}
                                    {note.qa_records.map((qa, i) => (
                                        <div key={i} className={s.qaRow}>
                                            <button
                                                type="button"
                                                className={`${s.qaQuestion} ${s.qaJump}`}
                                                onClick={() => startSeek(qa.timestamp)}
                                                title="跳到這個時間點"
                                                disabled={!canSeek}
                                            >
                                                Q · {fmtTime(qa.timestamp)}
                                            </button>
                                            {/* cp75.36 — question stays plain
                                                text (it's typically a short
                                                "What is X?" prompt; we don't
                                                want unintended ** / # / `
                                                characters to render). */}
                                            <div className={s.qaAnswer}>{qa.question}</div>
                                            {/* cp75.36 — answer is Markdown
                                                (generateQA may emit code
                                                fences, bullets, bold etc.).
                                                Same render stack as the
                                                summary box (cp75.29). */}
                                            <div
                                                className={s.qaAnswer}
                                                style={{
                                                    marginTop: 6,
                                                    color: 'var(--h18-text-mid)',
                                                }}
                                            >
                                                <ReactMarkdown
                                                    remarkPlugins={[remarkGfm]}
                                                    rehypePlugins={[rehypeSanitize]}
                                                >
                                                    {qa.answer}
                                                </ReactMarkdown>
                                            </div>
                                        </div>
                                    ))}
                                </>
                            ) : examMarks.length === 0 ? (
                                <div className={s.tabEmpty}>
                                    錄音時按「⚑」標記考點，就能在這裡回顧。
                                    {hasProvider && subs.length > 0 && '也可以從右上角的生成選單選擇「Q&A」。'}
                                </div>
                            ) : null}
                        </div>
                    )}
                </div>
            </div>

            {audioOpen && audioSrc && (
                <H18AudioPlayer
                    src={audioSrc}
                    lectureTitle={lecture.title}
                    onTimeUpdate={setCurrentSec}
                    seekTo={seekTo}
                    onClose={() => setAudioOpen(false)}
                />
            )}

            {/* Phase 7 S3c-2 (F1A + S7 + S8) — lecture edit modal */}
            <LectureEditDialog
                isOpen={editOpen}
                lecture={lecture}
                courses={allCourses}
                onClose={() => setEditOpen(false)}
                onSubmit={handleEditSubmit}
            />
        </div>
    );
}

/**
 * Phase 7 Sprint 2 R3 (S2.6 / S2.7) — inline summarize runner.
 *
 * Lives at module scope (not inside the component) so it can be invoked
 * from both the regenerate and retry click handlers without re-binding
 * to component-instance state. Mirrors the stop-pipeline pattern in
 * `recordingSessionService.runBackgroundSummary` (Sprint 2 Round 2)
 * intentionally — duplication is the cost of staying inside the
 * Sprint-2-R3 whitelist (we can't refactor the singleton). A future
 * sprint can lift this into `services/summarizeRunner.ts`.
 *
 * Reports progress + terminal status via the taskTracker; storage write
 * happens before `complete()` so subscribers reloading the note row see
 * the new summary text by the time they react to the `done` transition.
 */
async function runSummary(
    taskId: string,
    lectureId: string,
    title?: string,
    targets: RegenerateTarget[] = ['all'],
): Promise<void> {
    // cp75.31 — derive sub-tasks. cp75.32 — wired Q&A target.
    const all = targets.includes('all');
    const wantSummary = all || targets.includes('summary');
    const wantSections = all || targets.includes('sections');
    const wantQA = all || targets.includes('qa');

    // cp75.35 (Audit 8) — share one AbortController across all 4 LLM
    // calls. taskTracker dedup (cp75.14) + cancel cancel only the
    // wrapper task; without a shared signal the parallel summarize /
    // segmentSections / generateQA / extractActionItems calls would
    // keep running and race a fresh regen task. Subscribe to the
    // tracker; abort when this task transitions to cancelled / failed.
    const ac = new AbortController();
    const offTaskTrackerSub = taskTrackerService.subscribe((tasks) => {
        const me = tasks.find((t) => t.id === taskId);
        if (!me) return;
        // ac.abort() is idempotent — repeat calls on an already-aborted
        // controller are a no-op, so no need to pre-check.
        if (me.status === 'cancelled' || me.status === 'failed') {
            ac.abort();
        }
    });
    try {
        const subs = await storageService.getSubtitles(lectureId).catch(
            () => [] as Subtitle[],
        );
        const text = subs
            .map(
                (s) =>
                    s.fine_translation ||
                    s.text_zh ||
                    s.fine_text ||
                    s.text_en ||
                    '',
            )
            .filter(Boolean)
            .join('\n');
        // cp75.17 — also build timestamped transcript for the segmenter.
        // cp75.18 — three-way timestamp normalisation (relative / abs
        // seconds / abs ms). See recordingSessionService for full notes.
        const _firstTs = subs.length > 0 ? subs[0].timestamp : 0;
        const _normalizeTs: (t: number) => number =
            _firstTs >= 1_000_000_000_000
                ? (t: number) => Math.max(0, (t - _firstTs) / 1000)
                : _firstTs >= 1_000_000_000
                  ? (t: number) => Math.max(0, t - _firstTs)
                  : (t: number) => Math.max(0, t);
        const transcriptWithTs = subs
            .map((s) => {
                const txt = (
                    s.fine_translation ||
                    s.text_zh ||
                    s.fine_text ||
                    s.text_en ||
                    ''
                ).trim();
                if (!txt) return '';
                const ts = Math.floor(_normalizeTs(s.timestamp));
                const mm = Math.floor(ts / 60).toString().padStart(2, '0');
                const ss = Math.floor(ts % 60).toString().padStart(2, '0');
                return `[${mm}:${ss}] ${txt}`;
            })
            .filter(Boolean)
            .join('\n');
        if (text.trim().length < 100) {
            // Not enough content to bother — short-circuit to done so
            // the tracker row clears.
            taskTrackerService.complete(taskId);
            return;
        }
        taskTrackerService.update(taskId, { status: 'running' });

        // cp75.31/32 — short-circuit if neither summary, sections, nor
        // Q&A wanted. Action items always run alongside Q&A — no separate
        // target until cp75.33+ adds the UI surface.
        if (!wantSummary && !wantSections && !wantQA) {
            taskTrackerService.complete(taskId);
            return;
        }

        // Pick output language from the user's translation target.
        let lang: 'zh' | 'en' = 'zh';
        try {
            const settings = await storageService.getAppSettings();
            const tgt = settings?.translation?.target_language || 'zh-TW';
            lang = tgt.startsWith('zh') ? 'zh' : 'en';
        } catch {
            /* default zh */
        }

        const {
            summarizeStream,
            segmentSections,
            generateQA,
            extractActionItems,
        } = await import('../../services/llm/tasks');

        // cp75.17 — Look up duration once up-front for segmentation
        // timestamp clamping AND post-loop fallback merge.
        let durationSec = 0;
        try {
            const lec = await storageService.getLecture(lectureId);
            durationSec = lec?.duration ?? 0;
        } catch {
            /* keep 0 */
        }

        // cp75.17 — Section segmentation runs in parallel with summary.
        // See recordingSessionService for the full rationale; same
        // fall-back-to-## headings on failure. IIFE wraps both sync
        // throws and async rejections.
        const segmentationPromise: Promise<Section[] | null> = (async () => {
            if (!wantSections) return null; // cp75.31
            if (transcriptWithTs.length < 100) return null;
            try {
                return await segmentSections({
                    transcript: transcriptWithTs,
                    language: lang,
                    durationSec,
                    signal: ac.signal,
                });
            } catch (err) {
                console.warn(
                    '[H18ReviewPage] segmentSections failed, falling back to summary ## headings:',
                    err,
                );
                return null;
            }
        })();

        // cp75.32 — Q&A + action-items run in parallel with summary +
        // segmentation. Both swallow their own errors → empty array
        // fallback so Q&A regen is best-effort and never crashes the
        // whole pipeline. Action items always fire alongside Q&A — no
        // separate UI target yet (cp75.33+).
        const qaPromise: Promise<QARecord[]> = (async () => {
            if (!wantQA) return [];
            if (transcriptWithTs.length < 100) return [];
            try {
                return await generateQA({
                    transcript: transcriptWithTs,
                    language: lang,
                    signal: ac.signal,
                });
            } catch (err) {
                console.warn('[H18ReviewPage] generateQA failed:', err);
                return [];
            }
        })();
        const actionItemsPromise: Promise<ActionItem[]> = (async () => {
            if (!wantQA) return [];
            if (transcriptWithTs.length < 100) return [];
            try {
                return await extractActionItems({
                    transcript: transcriptWithTs,
                    language: lang,
                    durationSec,
                    signal: ac.signal,
                });
            } catch (err) {
                console.warn(
                    '[H18ReviewPage] extractActionItems failed:',
                    err,
                );
                return [];
            }
        })();

        let full = '';
        if (wantSummary) {
            let mapTotal = 0;
            let reduceChunks = 0;
            const mapSectionChars: Record<number, number> = {};
            const MAP_SECTION_PROGRESS_CAP_CHARS = 600;
            const computeMapProgress = (): number => {
                if (mapTotal <= 0) return 0.05;
                let acc = 0;
                for (let i = 1; i <= mapTotal; i++) {
                    const c = mapSectionChars[i] ?? 0;
                    acc += Math.min(1, c / MAP_SECTION_PROGRESS_CAP_CHARS);
                }
                const frac = Math.min(1, acc / mapTotal);
                return 0.05 + 0.4 * frac;
            };

            for await (const event of summarizeStream({
                content: text,
                language: lang,
                title,
                signal: ac.signal,
            })) {
                if (event.phase === 'map-start') {
                    mapTotal = event.sectionCount ?? 0;
                    taskTrackerService.update(taskId, {
                        progress: 0.05,
                        status: 'running',
                    });
                } else if (
                    event.phase === 'map-section-delta' &&
                    typeof event.delta === 'string'
                ) {
                    const idx = event.sectionIndex ?? 0;
                    if (idx > 0) {
                        mapSectionChars[idx] =
                            (mapSectionChars[idx] ?? 0) + event.delta.length;
                        taskTrackerService.update(taskId, {
                            progress: computeMapProgress(),
                            status: 'running',
                        });
                    }
                } else if (event.phase === 'map-section-done') {
                    const idx = event.sectionIndex ?? 0;
                    if (idx > 0) {
                        mapSectionChars[idx] = MAP_SECTION_PROGRESS_CAP_CHARS;
                    }
                    taskTrackerService.update(taskId, {
                        progress: computeMapProgress(),
                        status: 'running',
                    });
                } else if (event.phase === 'reduce-start') {
                    taskTrackerService.update(taskId, {
                        progress: 0.5,
                        status: 'running',
                    });
                } else if (event.phase === 'reduce-delta' && event.delta) {
                    full += event.delta;
                    reduceChunks += 1;
                    const reduceShare =
                        0.45 * (1 - 1 / (1 + reduceChunks * 0.15));
                    taskTrackerService.update(taskId, {
                        progress: Math.min(0.95, 0.5 + reduceShare),
                        status: 'running',
                    });
                } else if (event.phase === 'done' && event.fullText) {
                    full = event.fullText;
                }
            }
        }
        taskTrackerService.update(taskId, {
            progress: 0.97,
            status: 'running',
        });

        const existing = await storageService.getNote(lectureId).catch(
            () => null,
        );

        // cp75.31 — preserve fields the user did NOT regenerate.
        const finalSummary = wantSummary ? full : (existing?.summary ?? '');

        let sections: Section[];
        if (wantSections) {
            const segmented = await segmentationPromise;
            if (segmented && segmented.length > 0) {
                sections = segmented;
            } else {
                const { mergeExtractedSections } = await import(
                    '../../utils/summaryStructure'
                );
                sections = mergeExtractedSections(
                    finalSummary,
                    durationSec,
                    existing?.sections ?? [],
                );
            }
        } else {
            sections = existing?.sections ?? [];
        }

        // cp75.32 — fan in Q&A + action items. Both promises already
        // swallow errors so awaiting is non-throwing. When a regen run
        // returns empty for Q&A and we have a prior set, prefer the
        // prior set (re-running shouldn't wipe a prior good Q&A on a
        // flaky model output).
        let finalQa: QARecord[];
        let finalActionItems: ActionItem[];
        if (wantQA) {
            const newQa = await qaPromise;
            finalQa = newQa.length > 0 ? newQa : existing?.qa_records ?? [];
            const newAi = await actionItemsPromise;
            finalActionItems =
                newAi.length > 0 ? newAi : existing?.action_items ?? [];
        } else {
            finalQa = existing?.qa_records ?? [];
            finalActionItems = existing?.action_items ?? [];
        }

        await storageService.saveNote({
            lecture_id: lectureId,
            title: existing?.title ?? title ?? '',
            summary: finalSummary,
            sections,
            qa_records: finalQa,
            action_items: finalActionItems,
            generated_at: new Date().toISOString(),
        });
        taskTrackerService.complete(taskId);
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        taskTrackerService.fail(taskId, msg);
    } finally {
        // cp75.35 — always tear down the tracker subscription so we
        // don't leak a closure capturing `ac` for the lifetime of the
        // process. Idempotent (the unsub fn returned by subscribe is
        // safe to call multiple times — Set.delete is a no-op for
        // missing entries).
        offTaskTrackerSub();
    }
}

function CourseContextStrip({ course }: { course: Course }) {
    const sy = course.syllabus_info || {};
    const items: { label: string; value: string }[] = [];
    if (sy.instructor) items.push({ label: '老師', value: sy.instructor });
    if (sy.teaching_assistants) items.push({ label: '助教', value: sy.teaching_assistants });
    if (sy.location) items.push({ label: '地點', value: sy.location });
    if (sy.time) items.push({ label: '時間', value: sy.time });

    const grading = sy.grading || [];

    if (items.length === 0 && grading.length === 0) return null;

    return (
        <div className={s.ctxStrip}>
            {items.length > 0 && (
                <div className={s.ctxRow}>
                    {items.map((it) => (
                        <div key={it.label} className={s.ctxItem}>
                            <span className={s.ctxLabel}>{it.label}</span>
                            <span className={s.ctxValue}>{it.value}</span>
                        </div>
                    ))}
                </div>
            )}
            {grading.length > 0 && (
                <div className={s.ctxGrading}>
                    <span className={s.ctxLabel}>評分</span>
                    <div className={s.ctxGradingList}>
                        {grading.map((g, i) => (
                            <span key={i} className={s.ctxGradingChip}>
                                {g.item} {g.percentage}
                            </span>
                        ))}
                    </div>
                </div>
            )}
        </div>
    );
}

function renderNoteAsMarkdown(note: Note): string {
    const parts: string[] = [`# ${note.title}\n`];
    if (note.summary) parts.push(`> ${note.summary}\n`);
    for (const sec of note.sections) {
        parts.push(`## ${sec.title}\n`);
        if (sec.bullets && sec.bullets.length > 0) {
            for (const b of sec.bullets) parts.push(`- ${b}`);
            parts.push('');
        }
        if (sec.content) parts.push(sec.content + '\n');
    }
    return parts.join('\n');
}
