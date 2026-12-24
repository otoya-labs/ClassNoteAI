/** Main window routes, course selection and shared recording / tutor controls. */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { applyTheme, getSystemTheme, watchSystemTheme } from '../../utils/theme';
import { storageService } from '../../services/storageService';
import { authService } from '../../services/authService';
import { useAppSettings } from './useAppSettings';
import type { AIContext } from './useAIHistory';
import {
    loadCanvasCache,
    subscribeCanvasCache,
} from '../../services/canvasCacheService';
import type { Course } from '../../types';
import { calendarDayKey } from '../../utils/calendarDate';
import {
    parseNav,
    type H18ActiveNav,
    type H18OverlayNav,
} from '../../types/h18Nav';
import H18TopBar from './H18TopBar';
import H18Rail from './H18Rail';
import { keymapService } from '../../services/keymapService';
import { courseColor, courseShort } from './courseColor';
import { defaultLectureTitle } from './lectureTitle';
import { recordingSessionService } from '../../services/recordingSessionService';
import type { RecordingSessionState } from '../../services/__contracts__/recordingSessionService.contract';
import { confirmService } from '../../services/confirmService';
import { toastService } from '../../services/toastService';
import { fmtElapsed } from './useRecordingSession';
import { useAggregatedCanvasInbox } from './useAggregatedCanvasInbox';
import {
    getInboxState,
    subscribeInboxStates,
} from '../../services/inboxStateService';
import HomeLayout from './HomeLayout';
import CourseDetailPage from './CourseDetailPage';
import CourseEditPage from './CourseEditPage';
import AddCourseDialog from './AddCourseDialog';
import H18ReviewPage from './H18ReviewPage';
import H18AIDock from './H18AIDock';
import H18AIPage from './H18AIPage';
import ProfilePage from './ProfilePage';
import NotesLibrary from './NotesLibrary';
import DraggableAIFab from './DraggableAIFab';
import SearchOverlay, { type SearchAction } from './SearchOverlay';
import { H18TextContextMenu } from './H18TextContextMenu';
import {
    deriveAIContextForPage,
    loadLastReview,
    storeLastReview,
    type LastReviewState,
} from './aiContextDerivation';
import s from './H18DeepApp.module.css';

// (Placeholder helper removed in P6.9 — every nav target now has a real component)

export interface H18DeepAppProps {
    onRequestClose?: () => void;
}

/** How often a failed first load of the courses is tried again, and when. */
const COURSES_RETRIES = 10;
const COURSES_RETRY_MS = 1_000;

export default function H18DeepApp({ onRequestClose }: H18DeepAppProps) {
    const [activeNav, setActiveNav] = useState<H18ActiveNav>('home');
    const [overlayNav, setOverlayNav] = useState<H18OverlayNav>(null);
    const [theme, setTheme] = useState<'light' | 'dark'>(() =>
        document.documentElement.classList.contains('dark') ? 'dark' : 'light');
    const [courses, setCourses] = useState<Course[]>([]);
    /** Course shown in HomeLayout's Preview pane. Independent from
     *  activeNav — you can stay on home and inspect course X. */
    const [selectedCourseId, setSelectedCourseId] = useState<string | null>(null);
    const [isCourseDialogOpen, setIsCourseDialogOpen] = useState(false);
    const [addCoursePrefill, setAddCoursePrefill] = useState<
        { title?: string; canvasCourseId?: string } | undefined
    >(undefined);
    const [aiDockOpen, setAiDockOpen] = useState(false);

    // ─── S3b-2 · text context menu state ────────────────────────────
    // A global `contextmenu` listener (below) watches for right-clicks
    // on any input / textarea / contentEditable surface and pops a
    // H18TextContextMenu at the click coords. Component-level context
    // menus (CourseRailContextMenu, future LectureContextMenu) live on
    // their own elements and use stopPropagation; events that reach
    // document have already been ignored by them.
    const [textMenuState, setTextMenuState] = useState<{
        x: number;
        y: number;
        target: HTMLElement;
    } | null>(null);

    // ─── theme bootstrap ────────────────────────────────────────────
    useEffect(() => {
        applyTheme(theme);
    }, [theme]);

    const { settings, update } = useAppSettings();
    const themeMode = settings?.appearance?.themeMode ?? settings?.theme;
    useEffect(() => {
        if (themeMode === 'light' || themeMode === 'dark') {
            setTheme(themeMode);
            return;
        }
        if (!settings) return;
        setTheme(getSystemTheme());
        return watchSystemTheme(setTheme);
    }, [themeMode, settings]);

    // ─── courses load (rail chips) ──────────────────────────────────
    const reloadCourses = useCallback(async () => {
        try {
            const list = await storageService.listCourses();
            setCourses(list);
            // first-time: pick the first course as preview default
            setSelectedCourseId((cur) => list.some(course => course.id === cur) ? cur : list[0]?.id ?? null);
            return true;
        } catch (err) {
            console.warn('[H18DeepApp] listCourses failed:', err);
            setCourses([]);
            return false;
        }
    }, []);

    useEffect(() => {
        // An empty home page looks like lost courses, so a failed first load
        // (database busy or still opening) is tried again by itself.
        let retry: ReturnType<typeof setTimeout> | undefined;
        let closed = false;
        const load = async (retriesLeft: number) => {
            const loaded = await reloadCourses();
            if (loaded || closed || retriesLeft === 0) return;
            retry = setTimeout(() => void load(retriesLeft - 1), COURSES_RETRY_MS);
        };
        void load(COURSES_RETRIES);
        const onChange = () => {
            reloadCourses();
        };
        window.addEventListener('classnote-courses-changed', onChange);
        return () => {
            closed = true;
            clearTimeout(retry);
            window.removeEventListener('classnote-courses-changed', onChange);
        };
    }, [reloadCourses]);

    // ─── virtual (unpaired Canvas) courses for the rail ─────────────
    // Pull from the cached Canvas calendar feed; show what we know about
    // but the user hasn't created/paired/ignored locally yet.
    const [virtualCourses, setVirtualCourses] = useState<
        { canvasCourseId: string; fullTitle: string }[]
    >([]);

    const recomputeVirtual = useCallback(async () => {
        try {
            const cache = loadCanvasCache<{
                courses: { canvasCourseId: string; fullTitle: string }[];
            }>('calendar:global');
            if (!cache?.data?.courses) {
                setVirtualCourses([]);
                return;
            }
            const settings = await storageService.getAppSettings();
            const ignored = new Set(
                settings?.integrations?.canvas?.ignored_course_ids ?? [],
            );
            const localCanvasIds = new Set(
                courses
                    .map((c) => c.canvas_course_id)
                    .filter((x): x is string => !!x),
            );
            const virtual = cache.data.courses.filter(
                (c) =>
                    !localCanvasIds.has(c.canvasCourseId) &&
                    !ignored.has(c.canvasCourseId),
            );
            setVirtualCourses(virtual);
        } catch (err) {
            console.warn('[H18DeepApp] recomputeVirtual failed:', err);
            setVirtualCourses([]);
        }
    }, [courses]);

    useEffect(() => {
        void recomputeVirtual();
        const off = subscribeCanvasCache('calendar:global', () => {
            void recomputeVirtual();
        });
        const onSettings = () => void recomputeVirtual();
        window.addEventListener('classnote-settings-changed', onSettings);
        return () => {
            off();
            window.removeEventListener('classnote-settings-changed', onSettings);
        };
    }, [recomputeVirtual]);

    // ─── active recording detection (TopBar 中央 island) ─────────────
    // A database row can outlive a crash. App's recovery prompt owns those
    // rows. Only the live recorder may display a running timer here.
    const [activeRecLecture, setActiveRecLecture] = useState<{
        lectureId: string;
        courseId: string;
    } | null>(null);
    const [recElapsedSec, setRecElapsedSec] = useState(0);

    // Singleton subscription — drives both lecture identity and elapsed
    // counter. Singleton ticks elapsed at 4 Hz internally; floor to whole
    // seconds for the TopBar pill.
    useEffect(() => {
        const apply = (next: RecordingSessionState) => {
            const live =
                next.status === 'recording' ||
                next.status === 'paused' ||
                next.status === 'stopping';
            if (live && next.lectureId && next.courseId) {
                const courseId = next.courseId;
                const lectureId = next.lectureId;
                setActiveRecLecture((cur) => {
                    if (
                        cur &&
                        cur.lectureId === lectureId &&
                        cur.courseId === courseId
                    ) {
                        return cur;
                    }
                    return { lectureId, courseId };
                });
                setRecElapsedSec(Math.max(0, Math.floor(next.elapsed)));
            } else {
                setActiveRecLecture(null);
                setRecElapsedSec(0);
            }
        };
        // Push initial snapshot then subscribe — subscribe() also fires
        // synchronously on register, so this is mostly defensive.
        apply(recordingSessionService.getState());
        const unsub = recordingSessionService.subscribe(apply);
        return unsub;
    }, []);

    // Compute "L#" — 1-based index of the active recording within its
    // course's lecture list (sorted by created_at ASC). Re-loads when
    // the active recording changes; null while loading or unresolvable.
    const [activeRecLectureNumber, setActiveRecLectureNumber] = useState<number | null>(null);
    useEffect(() => {
        if (!activeRecLecture) {
            setActiveRecLectureNumber(null);
            return;
        }
        let cancelled = false;
        storageService
            .listLecturesByCourse(activeRecLecture.courseId)
            .then((list) => {
                if (cancelled) return;
                const sorted = [...list].sort(
                    (a, b) =>
                        new Date(a.created_at).getTime() -
                        new Date(b.created_at).getTime(),
                );
                const idx = sorted.findIndex(
                    (l) => l.id === activeRecLecture.lectureId,
                );
                setActiveRecLectureNumber(idx >= 0 ? idx + 1 : null);
            })
            .catch(() => {
                if (!cancelled) setActiveRecLectureNumber(null);
            });
        return () => {
            cancelled = true;
        };
    }, [activeRecLecture]);


    // ─── theme toggle (persist) ─────────────────────────────────────
    const toggleTheme = useCallback(() => {
        const next = theme === 'light' ? 'dark' : 'light';
        return update({
            theme: next,
            appearance: { ...settings?.appearance, themeMode: next },
        });
    }, [theme, settings?.appearance, update]);

    // ─── nav handler ────────────────────────────────────────────────
    const handleNav = useCallback((target: H18ActiveNav | 'add') => {
        if (target === 'add') {
            setIsCourseDialogOpen(true);
            return;
        }
        // Hopping to a course-shaped nav target also pins the home Preview
        // to that course, so when the user comes back to home they see
        // the course they were last looking at.
        if (typeof target === 'string') {
            if (target.startsWith('course:')) setSelectedCourseId(target.slice('course:'.length));
            else if (target.startsWith('course-edit:')) setSelectedCourseId(target.slice('course-edit:'.length));
            else if (target.startsWith('review:')) setSelectedCourseId(target.slice('review:'.length).split(':')[0]);
            else if (target.startsWith('recording:')) setSelectedCourseId(target.slice('recording:'.length));
        }
        setActiveNav(target);
        setOverlayNav(null);
    }, []);

    /**
     * Funnel for creating a new lecture row + navigating to its review
     * page. The actual recording start happens later on the recording
     * page itself; this function only:
     *   1. (S1.7 / W10) Gates against concurrent recording — if the
     *      singleton is already in `recording` / `paused`, ask the user
     *      whether to end the live session before opening a new one.
     *   2. Same-day dedup — if this course already has a lecture dated
     *      today, offer to open it instead of creating a duplicate.
     *   3. (S1.8 / N1) Threads `opts.scheduledDate` into the new
     *      lecture's `date` field — Inbox passes `nextClass.date`, rail
     *      / chip clicks fall through to "now". The schema column
     *      `started_at_ms` (V12) lands in Sprint 2.
     *
     * All entry points (rail course chip → handleCourseAction, home
     * `onStartNewLecture`, CourseDetailPage `onCreateLecture`, inbox
     * 「下一堂課」row) flow through this single helper, so wiring the
     * confirm gate here is sufficient for W10.
     */
    const startNewLectureFor = useCallback(
        async (
            courseId: string,
            opts?: { scheduledDate?: Date },
        ) => {
            try {
                // ─── S1.7 / W10 — concurrent recording gate ────────────
                const session = recordingSessionService.getState();
                if (
                    session.status === 'recording' ||
                    session.status === 'paused'
                ) {
                    // Compose a friendly label for the live session — try
                    // for the lecture title if we can find it.
                    let liveLabel = '目前錄音';
                    try {
                        if (session.lectureId) {
                            const live = await storageService.getLecture(
                                session.lectureId,
                            );
                            if (live?.title) liveLabel = `「${live.title}」`;
                        }
                    } catch {
                        /* fall back to default label */
                    }
                    const elapsedLabel = fmtElapsed(session.elapsed);
                    const ok = await confirmService.ask({
                        title: '已有錄音中',
                        message:
                            `${liveLabel}目前正在錄音 (${elapsedLabel})。\n\n` +
                            '要結束目前錄音再開始新課堂嗎？',
                        confirmLabel: '結束並開始新課堂',
                        cancelLabel: '取消',
                        variant: 'danger',
                    });
                    if (!ok) return;
                    try {
                        await recordingSessionService.stop();
                    } catch (err) {
                        toastService.error(
                            '結束舊錄音失敗',
                            err instanceof Error ? err.message : String(err),
                        );
                        return;
                    }
                }

                // Same-day collision check: if the course already has a
                // lecture dated today, ask whether to open it or create a
                // fresh blank one. Avoids the «每按一次「下一堂課」就生
                // 一個空白» pile-up that happens when the user opens the
                // home page repeatedly.
                const existingList = await storageService.listLecturesByCourse(courseId);
                const targetDate = opts?.scheduledDate ?? new Date();
                const targetIso = targetDate.toISOString();
                const targetDayKey = calendarDayKey(targetDate);
                const sameDay = existingList.find((l) => {
                    if (!l.date) return false;
                    return calendarDayKey(l.date) === targetDayKey;
                });
                if (sameDay) {
                    const choice = await confirmService.choose({
                        title: '已有一堂課',
                        message: `當天已有「${sameDay.title}」。要開啟這堂課，還是另外新增一堂空白課堂？`,
                        confirmLabel: '開啟現有的',
                        alternativeLabel: '新增空白',
                    });
                    if (choice === 'cancel') return;
                    if (choice === 'confirm') {
                        setSelectedCourseId(courseId);
                        setActiveNav(`review:${courseId}:${sameDay.id}`);
                        return;
                    }
                    // Fall through to create a new blank lecture.
                }

                const id = crypto.randomUUID();
                const now = new Date().toISOString();
                await storageService.saveLecture({
                    id,
                    course_id: courseId,
                    title: defaultLectureTitle(existingList.length + 1, targetDate),
                    // S1.8 — scheduledDate threads through here. Inbox
                    // 「下一堂課」passes nextClass.date so the lecture is
                    // tagged with the Canvas-derived class meeting time;
                    // rail / quick-record falls through to `new Date()`.
                    date: targetIso,
                    duration: 0,
                    status: 'draft',
                    created_at: now,
                    updated_at: now,
                });
                setSelectedCourseId(courseId);
                setActiveNav(`review:${courseId}:${id}`);
            } catch (err) {
                console.error('[H18DeepApp] create lecture failed:', err);
                toastService.error('無法開啟課堂', '尚未開始錄音，請重試。');
            }
        },
        [],
    );

    // v0.7.x: Listen for declarative nav requests dispatched from places
    // that don't have direct access to setActiveNav — e.g. an actionable
    // toast deep inside a service. Single global listener, fire-and-forget.
    const [profileInitialTab, setProfileInitialTab] = useState<
        | 'overview'
        | 'transcribe'
        | 'translate'
        | 'cloud'
        | 'appearance'
        | 'audio'
        | 'data'
        | 'integrations'
        | 'about'
        | undefined
    >(undefined);

    useEffect(() => {
        const onNavRequest = (e: Event) => {
            const detail = (e as CustomEvent<{
                target: import('../../services/toastService').ToastNavTarget;
            }>).detail;
            const target = detail?.target;
            if (!target) return;
            switch (target.kind) {
                case 'home':
                    setActiveNav('home');
                    break;
                case 'profile':
                    if (target.tab) setProfileInitialTab(target.tab);
                    setActiveNav('profile');
                    break;
                case 'course':
                    setSelectedCourseId(target.courseId);
                    setActiveNav(`course:${target.courseId}`);
                    break;
                case 'lecture':
                    setSelectedCourseId(target.courseId);
                    setActiveNav(`review:${target.courseId}:${target.lectureId}`);
                    break;
                case 'course-edit':
                    setSelectedCourseId(target.courseId);
                    setActiveNav(`course-edit:${target.courseId}`);
                    break;
            }
        };
        window.addEventListener('classnote-h18-nav-request', onNavRequest);
        return () =>
            window.removeEventListener(
                'classnote-h18-nav-request',
                onNavRequest,
            );
    }, []);

    const handleCourseAction = useCallback(
        (courseId: string, action: 'edit' | 'quick-record' | 'delete') => {
            if (action === 'edit') {
                setSelectedCourseId(courseId);
                setActiveNav(`course-edit:${courseId}`);
                return;
            }
            if (action === 'quick-record') {
                void startNewLectureFor(courseId);
                return;
            }
            if (action === 'delete') {
                void (async () => {
                    try {
                        await storageService.deleteCourse(courseId);
                        // If we were on a page tied to this course, bounce home
                        const nav = activeNav;
                        if (
                            nav === `course:${courseId}` ||
                            nav === `course-edit:${courseId}` ||
                            nav === `recording:${courseId}` ||
                            nav.startsWith(`review:${courseId}:`)
                        ) {
                            setActiveNav('home');
                        }
                        // Refresh the course list (rail / home / search)
                        window.dispatchEvent(
                            new CustomEvent('classnote-courses-changed'),
                        );
                    } catch (err) {
                        console.error('[H18DeepApp] delete course failed:', err);
                    }
                })();
                return;
            }
        },
        [activeNav, startNewLectureFor],
    );

    // ─── keyboard shortcuts ─────────────────────────────────────────
    // S3a-4: bindings now flow through keymapService — combos are
    // defined in DEFAULT_KEYMAP and user-customisable from PKeyboard.
    // We still gate `inEditor` here (rather than inside the service)
    // because that's a UI policy, not a key-matching concern: ⌘K
    // (search palette) is the one global escape hatch we still honour
    // inside inputs. The legacy `e.key === '/'` shortcut for AI dock
    // was dropped — its only motivation was muscle memory from before
    // ⌘J shipped, and overloading `/` makes it impossible to type a
    // slash without holding Mod.
    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            const target = e.target as HTMLElement | null;
            const tag = target?.tagName;
            const inEditor =
                tag === 'INPUT' ||
                tag === 'TEXTAREA' ||
                tag === 'SELECT' ||
                target?.isContentEditable === true;

            if (!inEditor && keymapService.matchesEvent('toggleTheme', e)) {
                e.preventDefault();
                void toggleTheme();
                return;
            }
            if (keymapService.matchesEvent('search', e)) {
                // search palette is the universal escape hatch —
                // intentionally still fires inside inputs.
                e.preventDefault();
                setOverlayNav('search');
                return;
            }
            if (!inEditor && keymapService.matchesEvent('toggleAiDock', e)) {
                e.preventDefault();
                if (activeNav !== 'ai') setAiDockOpen((v) => !v);
                return;
            }
            if (!inEditor && keymapService.matchesEvent('newCourse', e)) {
                e.preventDefault();
                setIsCourseDialogOpen(true);
                return;
            }
            if (!inEditor && keymapService.matchesEvent('goHome', e)) {
                e.preventDefault();
                setActiveNav('home');
                setOverlayNav(null);
                return;
            }
            if (!inEditor && keymapService.matchesEvent('goProfile', e)) {
                e.preventDefault();
                setActiveNav('profile');
                setOverlayNav(null);
                return;
            }
            if (e.key === 'Escape') {
                if (aiDockOpen) setAiDockOpen(false);
                else if (overlayNav) setOverlayNav(null);
                else if (isCourseDialogOpen) setIsCourseDialogOpen(false);
            }
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [toggleTheme, overlayNav, isCourseDialogOpen, aiDockOpen, activeNav]);

    // ─── S3b-2 · global contextmenu listener ─────────────────────────
    // Per PLAN §3b (F6): on text inputs we render H18TextContextMenu;
    // on every other surface we **just preventDefault** so the browser's
    // native (Inspect / Save Image / Reload) menu doesn't surface in a
    // shipped desktop app context. Component-level menus (e.g.
    // CourseRailContextMenu, LectureContextMenu) call e.stopPropagation
    // first, so they're unaffected — only the bubbling defaults that
    // reach `document` get suppressed.
    //
    // cp75.9 — restored the "其他 → preventDefault" half that the
    // earlier comment had carved out as a trade-off. The trade-off
    // (let users keep Inspect access) wasn't accepted by the spec; in
    // production builds Inspect is gone anyway, so the cost was zero.
    useEffect(() => {
        const onContextMenu = (e: MouseEvent) => {
            const target = e.target as HTMLElement | null;
            if (!target) return;
            const isInput =
                target instanceof HTMLInputElement ||
                target instanceof HTMLTextAreaElement;
            const isContentEditable = target.isContentEditable === true;
            if (isInput || isContentEditable) {
                e.preventDefault();
                setTextMenuState({ x: e.clientX, y: e.clientY, target });
                return;
            }
            // F6: every non-text surface — we don't open anything, but
            // the browser's native menu is suppressed. Component-level
            // ctx menus must call e.stopPropagation before bubbling here
            // (they already do; verified for course rail / lecture row).
            e.preventDefault();
        };
        document.addEventListener('contextmenu', onContextMenu);
        return () =>
            document.removeEventListener('contextmenu', onContextMenu);
    }, []);

    const parsed = useMemo(() => parseNav(activeNav), [activeNav]);

    // cp75.30 — remember the last review:cid:lid the user landed on so
    // navigating to /ai afterwards still gives the AI tutor a lecture
    // scope. Hydrated from localStorage once on mount; updated whenever
    // the route enters a review page with both ids resolved.
    const [lastReview, setLastReview] = useState<LastReviewState | undefined>(
        () => loadLastReview(),
    );
    useEffect(() => {
        if (
            parsed.kind === 'review' &&
            parsed.lectureId &&
            parsed.courseId
        ) {
            const next: LastReviewState = {
                lectureId: parsed.lectureId,
                courseId: parsed.courseId,
            };
            setLastReview((prev) =>
                prev?.lectureId === next.lectureId &&
                prev?.courseId === next.courseId
                    ? prev
                    : next,
            );
            storeLastReview(next);
        }
    }, [parsed]);

    // Remember the source route together with the scope. An explicit global
    // dock must remain global even if a lecture was opened earlier today.
    const [tutorPage, setTutorPage] = useState<{ from: H18ActiveNav; scope: AIContext }>();
    const currentContext: AIContext = parsed.kind === 'recording'
        ? activeRecLecture?.courseId === parsed.courseId
            ? { kind: 'lecture', ...activeRecLecture }
            : { kind: 'course', courseId: parsed.courseId }
        : deriveAIContextForPage(parsed, lastReview) ?? { kind: 'global' };
    const scope = parsed.kind === 'ai' && tutorPage ? tutorPage.scope : currentContext;
    const courseTitle = courses.find(c => c.id === scope.courseId)?.title;
    const [lectureLabel, setLectureLabel] = useState<{ id: string; title: string }>();
    useEffect(() => {
        const id = scope.lectureId;
        if (!id || !courseTitle) return;
        let cancelled = false;
        void storageService.getLecture(id).then(lecture => {
            if (!cancelled && lecture && !lecture.is_deleted && lecture.course_id === scope.courseId) {
                setLectureLabel({ id, title: lecture.title });
            }
        }).catch(() => { /* keep the course label if the lecture is unavailable */ });
        return () => { cancelled = true; };
    }, [scope.lectureId, scope.courseId, courseTitle]);
    const tutorContext: AIContext = {
        ...scope,
        label: scope.kind === 'lecture'
            ? [courseTitle, lectureLabel?.id === scope.lectureId ? lectureLabel?.title : undefined]
                .filter(Boolean).join(' · ')
            : courseTitle,
    };
    const openTutor = (explicit?: AIContext) => {
        if (activeNav === 'ai') return;
        // Only the general rail/search entry may resume a previous lecture.
        const resume = currentContext.kind === 'global' && courses.some(c => c.id === lastReview?.courseId)
            ? deriveAIContextForPage({ kind: 'ai' }, lastReview) : undefined;
        setTutorPage({ from: activeNav, scope: explicit ?? resume ?? currentContext });
        setAiDockOpen(false);
        handleNav('ai');
    };

    // ─── inbox aggregation for TopBar count + Rail per-course badge ──
    // We re-run useAggregatedCanvasInbox here (H18Inbox uses it too —
    // both share the canvasCache so the second hook is essentially free).
    const { items: inboxItems } = useAggregatedCanvasInbox(courses);

    // Re-render whenever any inbox state (snoozed/done) flips.
    const [inboxStateTick, setInboxStateTick] = useState(0);
    useEffect(() => {
        const off = subscribeInboxStates(() => setInboxStateTick((n) => n + 1));
        // Lazy-expire snoozes once a minute.
        const interval = setInterval(() => setInboxStateTick((n) => n + 1), 60_000);
        return () => {
            off();
            clearInterval(interval);
        };
    }, []);

    const { inboxTotal, urgentByCourse } = useMemo(() => {
        const now = Date.now();
        let total = 0;
        const byCourse = new Map<string, number>();
        for (const it of inboxItems) {
            const st = getInboxState(it.id, now);
            if (st.state !== 'pending') continue;
            total += 1;
            if (it.urgent && it.courseId) {
                byCourse.set(
                    it.courseId,
                    (byCourse.get(it.courseId) ?? 0) + 1,
                );
            }
        }
        return { inboxTotal: total, urgentByCourse: byCourse };
        // inboxStateTick intentionally a dep so we recompute on state change
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [inboxItems, inboxStateTick]);

    const homeVariant = settings?.appearance?.layout ?? 'A';

    // ─── main content dispatch ──────────────────────────────────────
    const selectedCourse = courses.find((c) => c.id === selectedCourseId) ?? null;

    const renderMain = () => {
        switch (parsed.kind) {
            case 'home':
                return (
                    <HomeLayout
                        courses={courses}
                        selectedCourse={selectedCourse}
                        variant={homeVariant}
                        onPickCourse={(id) => setSelectedCourseId(id)}
                        onOpenCourse={(id) => handleNav(`course:${id}`)}
                        onEditCourse={(id) => handleNav(`course-edit:${id}`)}
                        onAskCourse={(courseId) => openTutor({ kind: 'course', courseId })}
                        onOpenLecture={(courseId, lectureId) =>
                            setActiveNav(`review:${courseId}:${lectureId}`)
                        }
                        onStartNewLecture={(courseId, opts) =>
                            void startNewLectureFor(courseId, opts)
                        }
                    />
                );
            case 'notes':
                return (
                    <NotesLibrary
                        courses={courses}
                        onBack={() => setActiveNav('home')}
                        onOpenLecture={(courseId, lectureId) =>
                            setActiveNav(`review:${courseId}:${lectureId}`)
                        }
                    />
                );
            case 'ai':
                return (
                    <H18AIPage
                        onBack={() => handleNav(tutorPage?.from ?? 'home')}
                        aiContext={tutorContext}
                    />
                );
            case 'profile':
                return (
                    <ProfilePage
                        onBack={() => {
                            setProfileInitialTab(undefined);
                            setActiveNav('home');
                        }}
                        initialTab={profileInitialTab}
                        effectiveTheme={theme}
                        onToggleTheme={() => void toggleTheme()}
                    />
                );
            case 'course':
            case 'recording':
                return (
                    <CourseDetailPage
                        courseId={parsed.courseId}
                        onBack={() => setActiveNav('home')}
                        onSelectLecture={(lectureId: string) =>
                            setActiveNav(`review:${parsed.courseId}:${lectureId}`)
                        }
                        onEditCourse={() =>
                            setActiveNav(`course-edit:${parsed.courseId}`)
                        }
                        onCreateLecture={() => void startNewLectureFor(parsed.courseId)}
                    />
                );
            case 'course-edit':
                return (
                    <CourseEditPage
                        courseId={parsed.courseId}
                        onBack={() => setActiveNav(`course:${parsed.courseId}`)}
                    />
                );
            case 'review':
                return (
                    <H18ReviewPage
                        courseId={parsed.courseId}
                        lectureId={parsed.lectureId}
                        onBack={() => setActiveNav(`course:${parsed.courseId}`)}
                    />
                );
        }
    };

    // True when we're currently displaying H18RecordingPage (review:cid:lid
    // where lecture status='recording'). Hide the floating AI fab here so it
    // doesn't overlap the transport bar's 「結束 · 儲存」red button.
    const isOnRecordingPage =
        parsed.kind === 'review' &&
        activeRecLecture != null &&
        parsed.lectureId === activeRecLecture.lectureId;

    // Build active recording payload for TopBar island.
    // 當使用者已經在錄音頁就不要再顯示 TopBar 的 island — 否則畫面會
    // 同時看到上方膠囊跟下方 transport bar 兩個 elapsed 計時器。
    const activeRecCourse = activeRecLecture
        ? courses.find((c) => c.id === activeRecLecture.courseId)
        : null;
    const activeRecording = activeRecLecture && activeRecCourse && !isOnRecordingPage
        ? {
              courseShort: courseShort(
                  activeRecCourse.title,
                  activeRecCourse.keywords,
              ),
              courseColor: courseColor(activeRecCourse.id),
              lectureNumber: activeRecLectureNumber ?? '—',
              elapsedSec: recElapsedSec,
              onClick: () =>
                  setActiveNav(
                      `review:${activeRecLecture.courseId}:${activeRecLecture.lectureId}`,
                  ),
          }
        : null;

    return (
        <div className={s.root}>
            <H18TopBar
                showWindowControls
                onRequestClose={onRequestClose}
                onOpenSearch={() => setOverlayNav('search')}
                effectiveTheme={theme}
                onToggleTheme={() => void toggleTheme()}
                inboxCount={inboxTotal}
                onOpenInbox={() => setActiveNav('home')}
                activeRecording={activeRecording}
            />
            <div className={s.layout}>
                <H18Rail
                    activeNav={activeNav}
                    onNav={(target) => target === 'ai' ? openTutor() : handleNav(target)}
                    courses={courses}
                    virtualCourses={virtualCourses}
                    onPickVirtualCourse={(canvasCourseId, fullTitle) => {
                        setAddCoursePrefill({ title: fullTitle, canvasCourseId });
                        setIsCourseDialogOpen(true);
                    }}
                    avatarInitial={Array.from(authService.getUser()?.username.trim() ?? '')[0]?.toUpperCase() || 'U'}
                    onCourseAction={handleCourseAction}
                    urgentByCourseId={urgentByCourse}
                />
                <main className={s.main}>{renderMain()}</main>
            </div>

            {/* Draggable AI fab — drag to reposition + snap to nearest edge,
                position persisted to localStorage. Not on the settings page:
                its controls sit on the right edge, exactly under the fab, and
                the AI is still one click away in the rail (and on ⌘J). */}
            {parsed.kind !== 'ai' && parsed.kind !== 'profile' && !aiDockOpen && (
                <DraggableAIFab
                    onClick={() => setAiDockOpen(true)}
                    recording={isOnRecordingPage}
                />
            )}

            {/* H18 AIDock floating overlay (⌘J 切換) */}
            <H18AIDock
                open={aiDockOpen}
                onClose={() => setAiDockOpen(false)}
                onExpand={() => openTutor(currentContext)}
                aiContext={tutorContext}
            />

            <SearchOverlay
                open={overlayNav === 'search'}
                onClose={() => setOverlayNav(null)}
                onAction={(action: SearchAction) => {
                    switch (action.kind) {
                        case 'open-course':
                            setActiveNav(`course:${action.courseId}`);
                            break;
                        case 'open-lecture':
                            setActiveNav(`review:${action.courseId}:${action.lectureId}`);
                            break;
                        case 'home':
                            setActiveNav('home');
                            break;
                        case 'add-course':
                            setIsCourseDialogOpen(true);
                            break;
                        case 'open-ai':
                            openTutor();
                            break;
                        case 'open-settings':
                            setActiveNav('profile');
                            break;
                    }
                }}
            />

            {/* S3b-2 · text right-click menu (input / textarea / contenteditable) */}
            {textMenuState && (
                <H18TextContextMenu
                    x={textMenuState.x}
                    y={textMenuState.y}
                    target={textMenuState.target}
                    onClose={() => setTextMenuState(null)}
                />
            )}

            {/* 新增課程 dialog — H18 重寫版 (P6.3) */}
            <AddCourseDialog
                isOpen={isCourseDialogOpen}
                onClose={() => {
                    setIsCourseDialogOpen(false);
                    setAddCoursePrefill(undefined);
                }}
                prefill={addCoursePrefill}
                onSubmit={async (title, keywords, pdfData, description, canvasCourseId, agentResult) => {
                    if (!title.trim()) return;
                    try {
                        const newCourseId = crypto.randomUUID();
                        const now = new Date().toISOString();
                        if (agentResult) {
                            // URL agent path: syllabus 已經 AI 整理過，直接落地，
                            // 別再走 saveCourseWithSyllabus (會再跑一次 extractSyllabus)。
                            // 把 sourceText 塞進 _classnote_raw_description 給未來
                            // 「⟳ 重新生成」用，狀態標 'ready' 走完整 metadata。
                            const stampedSyllabus = {
                                ...agentResult.syllabus,
                                _classnote_status: 'ready',
                                _classnote_source: 'description',
                                _classnote_updated_at: now,
                                _classnote_raw_description: agentResult.sourceText,
                            } as unknown as typeof agentResult.syllabus;
                            await storageService.saveCourse({
                                id: newCourseId,
                                user_id: '',
                                title,
                                description: '',
                                keywords,
                                syllabus_info: stampedSyllabus,
                                canvas_course_id: canvasCourseId,
                                created_at: now,
                                updated_at: now,
                            });
                        } else {
                            await storageService.saveCourseWithSyllabus(
                                {
                                    id: newCourseId,
                                    user_id: '',
                                    title,
                                    description: description || '',
                                    keywords,
                                    syllabus_info: undefined,
                                    canvas_course_id: canvasCourseId,
                                    created_at: now,
                                    updated_at: now,
                                },
                                { pdfData, triggerSyllabusGeneration: true },
                            );
                        }
                        setIsCourseDialogOpen(false);
                        setAddCoursePrefill(undefined);
                        await reloadCourses();
                        handleNav(`course:${newCourseId}`);
                        return newCourseId;
                    } catch (err) {
                        console.error('[H18DeepApp] create course failed:', err);
                        toastService.error('無法建立課程', err instanceof Error ? err.message : String(err));
                    }
                }}
            />

        </div>
    );
}

