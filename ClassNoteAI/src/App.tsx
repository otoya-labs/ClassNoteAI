import { useMemo, useEffect, useRef, useState } from "react";

import { UpdateProvider } from "./components/h18/UpdatePrompt";
import H18DeepApp from "./components/h18/H18DeepApp";
import { FirstRunTitleBar } from "./components/WindowControls";
import { applyTheme } from "./utils/theme";
import LoginScreen from "./components/LoginScreen";
import ErrorBoundary from "./components/ErrorBoundary";
import SetupWizard from "./components/SetupWizard";
import RecoveryPromptModal from "./components/RecoveryPromptModal";
import ToastContainer from "./components/ToastContainer";
import ConfirmDialog from "./components/ConfirmDialog";
import RecordingSafetyPrompt from "./components/RecordingSafetyPrompt";
import RecordingStorageAlert from "./components/RecordingStorageAlert";
import AIChatWindow from "./components/AIChatWindow";
import type { RecoverableSession } from "./services/recordingRecoveryService";
import { storageService } from "./services/storageService";
import { gemmaLaunchArgs, type GemmaSidecarStatus } from "./services/gemmaSidecar";
import { setupService } from "./services/setupService";
import { toastService } from "./services/toastService";
import { confirmService } from "./services/confirmService";
import {
  buildEmptyRecordingNotice,
  buildInterruptedRecordingNotice,
} from "./services/recordingInterruptionNotice";
import { audioDeviceService } from "./services/audioDeviceService";
import { recordingSessionService } from "./services/recordingSessionService";
import type { RecordingSessionState } from "./services/recordingSessionService";
import { taskTrackerService } from "./services/taskTrackerService";
import { attachQuitGuard } from "./services/quitGuard";
import { useAgentAutomationBridge } from "./services/agentAutomationService";
import { useAgentAiStateBridge } from "./services/agentAiStateService";
import { useAgentWorkflowBridge } from "./services/agentWorkflowService";
import { useAuth } from "./contexts/AuthContext";
import type { User } from "./services/authService";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";

type AppState = 'loading' | 'setup' | 'ready';
const bootTime = Date.now();

// A new lecture can be present in SQLite before the microphone starts or
// the first PCM chunk is written. Only reconcile rows from an earlier run.
export function isPriorSession(
    lecture: { id: string; createdAt?: string },
    current: RecordingSessionState,
    startedAt = bootTime,
): boolean {
    if (lecture.id === current.lectureId) return false;
    return !lecture.createdAt || Date.parse(lecture.createdAt) < startedAt;
}

/**
 * S1.10 — App close-request handler dependencies.
 *
 * Lifted out of the useEffect into a dependency-injected pure function so
 * the close flow is unit-testable without spinning up the entire App tree
 * (login → setup → H18DeepApp → all the boot side-effects). Production
 * calls fill these in with the real singletons; tests pass mocks.
 */
export interface CloseRequestDeps {
    installingUpdate?: { current: boolean };
    recordingSession: {
        getState: () => RecordingSessionState;
        mustFinalizeSync: () => Promise<boolean>;
    };
    confirm: {
        canAsk?: () => boolean;
        ask: (req: {
            title: string;
            message: string;
            confirmLabel?: string;
            cancelLabel?: string;
            variant?: 'default' | 'danger';
        }) => Promise<boolean>;
    };
    toast: { warning: (message: string, detail?: string) => void };
    win: { destroy: () => Promise<void> };
    /** Ends the whole app, including a detached AI tutor window. */
    quit?: () => Promise<void>;
}

/** The custom close button and the native close event share a single prompt
 *  and a single save. destroy() avoids dispatching another close request.
 *  An app-level quit joins the same flow, upgrading a pending close. */
export function createCloseRequestHandler(deps: CloseRequestDeps) {
    let pending = false;
    let quitting = false;
    // Without a mounted dialog nobody can answer. Take the confirming
    // choice, which saves first, rather than leave the app unable to close.
    const ask = (req: Parameters<CloseRequestDeps['confirm']['ask']>[0]) =>
        deps.confirm.canAsk?.() === false ? Promise.resolve(true) : deps.confirm.ask(req);
    return async (
        event?: { preventDefault: () => void },
        scope: 'window' | 'app' = 'window',
    ): Promise<void> => {
        // Tauri would otherwise destroy the window after this handler returns,
        // even for a repeated request while the first one is still pending.
        event?.preventDefault();
        if (deps.installingUpdate?.current) return;
        if (scope === 'app') quitting = true;
        if (pending) return;
        pending = true;
        try {
            const state = deps.recordingSession.getState();
            if (state.status === 'stopping') {
                deps.toast.warning('正在儲存錄音', '請等儲存完成後再關閉視窗。');
                return;
            }
            if (state.status === 'recording' || state.status === 'paused') {
                const elapsedMin = Math.max(1, Math.round(state.elapsed / 60));
                const ok = await ask({
                    title: '正在錄音',
                    message: `課堂錄音 (${elapsedMin} 分鐘) 仍在進行中。要結束並儲存嗎？`,
                    confirmLabel: '儲存並關閉',
                    cancelLabel: '取消',
                    variant: 'danger',
                });
                if (!ok) return;
                const current = deps.recordingSession.getState();
                if (current.lectureId !== state.lectureId ||
                    (current.status !== 'recording' && current.status !== 'paused')) return;
                if (!await deps.recordingSession.mustFinalizeSync()) {
                    deps.toast.warning('視窗仍開啟', '錄音未能完整儲存，請檢查錄音和字幕。');
                    return;
                }
            } else if (state.stopPhase === 'failed') {
                const ok = await ask({
                    title: '錄音未完整儲存',
                    message: '關閉後可能遺失部分錄音或字幕。仍要關閉視窗嗎？',
                    confirmLabel: '仍要關閉',
                    cancelLabel: '取消',
                    variant: 'danger',
                });
                if (!ok) return;
            }

            // A new session may have started while awaiting a dialog or IPC.
            const latest = deps.recordingSession.getState();
            if (latest.status !== 'idle' && latest.status !== 'stopped') return;
            await (quitting && deps.quit ? deps.quit() : deps.win.destroy());
        } catch (err) {
            console.error('[App] Could not close window:', err);
            deps.toast.warning('無法關閉視窗', '請確認錄音已儲存後再試。');
        } finally {
            pending = false;
            quitting = false;
        }
    };
}

/**
 * cp75.27 P1-F — App boot recovery → hard-delete sweep ordering.
 *
 * Pre-cp75.27 the orphan-recovery scan (1.5s after appState=ready) and
 * the 30-day hard-delete sweep (5s after ready) ran on independent
 * `setTimeout`s. Race window: a lecture flagged for crash recovery at
 * 1.5s could ALSO match the `is_deleted = 1 AND deleted_at < cutoff`
 * predicate at 5s, get physically deleted before the user could click
 * "回復" in the recovery modal, then `finalize_recording` would crash
 * with "lecture row not found" when the user finally hit OK.
 *
 * Fix: chain the two phases in a single async sequence — recovery scan
 * runs first, hard-delete only fires once the scan completes (and only
 * if the caller is still mounted). The 5s mark is replaced with a
 * "scan done + small grace" delay; in practice that lands close to the
 * old 5s anyway because the scan itself is ~3.5s of IPC.
 *
 * DI'd so we can unit-test the ordering without spinning the full App
 * tree. The grace-period sleep is also injected (tests pass a
 * synchronous resolver) so the suite doesn't actually wait.
 */
export interface BootRecoverySweepDeps {
    /** Recovery scan + orphan cleanup. Must resolve before the sweep
     *  fires, even if it errors — we still want trash GC to happen. */
    runRecoveryScan: () => Promise<void>;
    /** Hard-delete rows older than `days` for `userId`. Returns the
     *  purged ids so the caller can toast. */
    hardDelete: (days: number, userId: string) => Promise<string[]>;
    /** Lookup the active user. */
    getUserId: () => string;
    /** Toast surface. Only `info` and `warning` paths are exercised. */
    toast: {
        info: (message: string, detail?: string) => void;
    };
    /** Injected for tests; production passes `(ms) => new Promise(...)`. */
    sleep: (ms: number) => Promise<void>;
    /** Cancellation guard — set to true in the effect cleanup so a fast
     *  unmount (e.g. test teardown, login change) doesn't fire the
     *  sweep against a torn-down App. */
    isCancelled: () => boolean;
    /** Grace period (ms) between scan completion and sweep. Defaults to
     *  3500 in production so the boot toast queue (migration notice,
     *  interrupted recording) lands first. */
    sweepGraceMs?: number;
}

export async function runBootRecoveryThenSweep(
    deps: BootRecoverySweepDeps,
): Promise<void> {
    // Phase 1: orphan-recovery scan. Errors are NOT fatal — we still
    // want the GC to fire so the user's trash doesn't grow unboundedly
    // just because the scan IPC happened to fail this boot.
    try {
        await deps.runRecoveryScan();
    } catch (err) {
        console.warn('[App] Crash-recovery scan failed (non-fatal):', err);
    }
    if (deps.isCancelled()) return;

    // Phase 2: small grace period so any toast / modal triggered by the
    // recovery scan paints before the GC toast lands on top of it.
    const grace = deps.sweepGraceMs ?? 3500;
    await deps.sleep(grace);
    if (deps.isCancelled()) return;

    // Phase 3: 30-day hard-delete sweep. cp75.6 — scoped to the active
    // user_id so user B's login doesn't get blamed for purging user A's
    // trash.
    try {
        const userId = deps.getUserId();
        const ids = await deps.hardDelete(30, userId);
        if (ids && ids.length > 0) {
            deps.toast.info(
                '已永久清除舊資料',
                `${ids.length} 個 30 天以上的垃圾桶項目已清除`,
            );
        }
    } catch (err) {
        console.warn('[App] hard_delete_trashed_older_than failed:', err);
    }
}

function App() {
  const { user } = useAuth();
  useAgentAutomationBridge();

  // Detached AI 助教 webview: spawned by openDetachedAiTutor with the
  // `?aiTutorWindow=1` query flag. That window shares this bundle
  // (Tauri serves the same `/` index.html) so we branch at the top of
  // App to render a minimal standalone shell instead of H18DeepApp.
  // The main window already passed setup when the user opened the tutor.
  const aiTutorWindow = typeof window !== 'undefined' &&
    new URLSearchParams(window.location.search).get('aiTutorWindow') === '1';
  if (aiTutorWindow) {
    if (!user) return <><FirstRunTitleBar /><LoginScreen onComplete={() => {}} /></>;
    return (
      <ErrorBoundary>
        <AIChatWindow />
        <ToastContainer />
        <ConfirmDialog />
      </ErrorBoundary>
    );
  }

  return <MainWindow user={user} />;
}

function MainWindow({ user }: { user: User | null }) {
  const installingUpdate = useRef(false);
  const requestClose = useMemo(() => createCloseRequestHandler({
    installingUpdate,
    recordingSession: recordingSessionService,
    confirm: confirmService,
    toast: toastService,
    win: { destroy: () => getCurrentWindow().destroy() },
    quit: () => invoke<void>('quit_guard_exit'),
  }), []);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    (async () => {
      try {
        const dispose = await getCurrentWindow().onCloseRequested(event => requestClose(event));
        if (cancelled) dispose();
        else unlisten = dispose;
      } catch (err) {
        console.warn('[App] onCloseRequested wire-up failed:', err);
      }
    })();
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [requestClose]);

  useEffect(() => {
    let detach: (() => void) | undefined;
    let cancelled = false;
    void attachQuitGuard(recordingSessionService, () => void requestClose(undefined, 'app'))
      .then(dispose => {
        if (cancelled) dispose();
        else detach = dispose;
      })
      .catch(err => console.warn('[App] quit guard wire-up failed:', err));
    return () => {
      cancelled = true;
      detach?.();
    };
  }, [requestClose]);

  // One update check per launch, including login and setup. Keep setup and
  // credentials scoped to a signed-in user, even when switching accounts.
  return (
    <UpdateProvider installing={installingUpdate}>
      {user
        ? <SignedInApp key={user.username} user={user} onRequestClose={() => void requestClose()} />
        : <><FirstRunTitleBar /><LoginScreen onComplete={() => {}} /><ToastContainer /></>}
    </UpdateProvider>
  );
}

function ReadyApp({ onRequestClose }: { onRequestClose: () => void }) {
  // Model discovery may authenticate with the selected provider. Wait
  // until the user has finished (or skipped) choosing one.
  useAgentAiStateBridge();
  useAgentWorkflowBridge();
  return <H18DeepApp onRequestClose={onRequestClose} />;
}

function SignedInApp({ user, onRequestClose }: { user: User; onRequestClose: () => void }) {
  const [appState, setAppState] = useState<AppState>('loading');
  const [recoverableSessions, setRecoverableSessions] = useState<RecoverableSession[]>([]);

  // Check setup status on mount
  useEffect(() => {
    const checkSetup = async () => {
      try {
        const isComplete = await setupService.isComplete();
        setAppState(isComplete ? 'ready' : 'setup');
      } catch (error) {
        console.error('Failed to check setup status:', error);
        // If check fails, assume setup is needed
        setAppState('setup');
      }
    };
    checkSetup();
  }, []);

  // Recover stale syllabus generations left over from a prior session.
  // Background LLM tasks are fire-and-forget (`void`), so if the app was
  // closed mid-flight the course stays stuck in `_classnote_status=generating`
  // and the UI shows a perpetual spinner. Flip those to `failed` with a
  // retry hint once, right after we know we're in a ready state.
  useEffect(() => {
    if (appState !== 'ready') return;
    storageService
      .recoverStaleGeneratingSyllabuses()
      .catch((err) => console.warn('[App] 課程大綱狀態回收失敗：', err));
  }, [appState]);

  // cp75.5 — load saved keyboard-shortcut overrides from the active
  // user's AppSettings into the keymapService singleton. The service's
  // internal `hydrate()` was previously never called, so customised
  // shortcuts saved through PKeyboard round-tripped to disk but never
  // applied at runtime — every restart silently reverted to defaults.
  // Re-runs on user change so a logout/login flow picks up the new
  // user's bindings.
  useEffect(() => {
    if (appState !== 'ready') return;
    void import('./services/keymapService')
      .then(({ keymapService }) => keymapService.hydrate())
      .catch((err) =>
        console.warn('[App] keymap hydrate failed:', err),
      );
  }, [appState, user]);

  // Background audio-link audit for completed lectures. This fixes the
  // "DB points at a stale absolute path from an older install/home dir"
  // class of bug even before the user re-opens the affected lecture.
  useEffect(() => {
    if (appState !== 'ready' || !user) return;
    const t = setTimeout(async () => {
      try {
        const [lectures, { auditCompletedLectureAudioLinks }] = await Promise.all([
          storageService.listLectures(),
          import('./services/audioPathService'),
        ]);
        const result = await auditCompletedLectureAudioLinks(lectures);
        if (result.recoveredLectureIds.length > 0) {
          console.log(
            `[App] Recovered broken audio links for ${result.recoveredLectureIds.length} lecture(s):`,
            result.recoveredLectureIds,
          );
        }
        if (result.unresolvedLectureIds.length > 0) {
          console.warn(
            '[App] Some lecture audio links are still broken after recovery:',
            result.unresolvedLectureIds,
          );
        }
      } catch (err) {
        console.warn('[App] Audio link audit failed (non-fatal):', err);
      }
    }, 2500);
    return () => clearTimeout(t);
  }, [appState, user]);

  // 初始化主題
  useEffect(() => {
    const initTheme = async () => {
      try {
        const settings = await storageService.getAppSettings();
        applyTheme(settings?.appearance?.themeMode ?? settings?.theme ?? 'light');
      } catch (error) {
        console.error('Failed to load theme settings:', error);
      }
    };
    initTheme();
  }, []);

  // App-level 音訊裝置同步：啟動後先 enumerate，之後靠
  // focus / visibility / devicechange 自動刷新，避免設定頁成為
  // 唯一會修復 stale device 狀態的入口。
  useEffect(() => {
    if (appState !== 'ready' || !user) return;

    let cancelled = false;
    void audioDeviceService.initialize().catch((error) => {
      if (!cancelled) {
        console.warn('[App] Failed to initialize audio device service:', error);
      }
    });

    return () => {
      cancelled = true;
      audioDeviceService.destroy();
    };
  }, [appState, user]);

  // Start only after login so the saved provider, opt-out, model and port
  // apply before the first local translation request.
  useEffect(() => {
    if (appState !== 'ready' || !user) return;
    let cancelled = false;
    void (async () => {
      try {
        const t = (await storageService.getAppSettings())?.translation;
        if (cancelled || t?.enabled === false || (t?.provider ?? 'gemma') !== 'gemma') return;
        const { invoke } = await import('@tauri-apps/api/core');
        const status = await invoke<GemmaSidecarStatus>('get_gemma_status');
        if (cancelled || status?.sidecar_running) return;
        const args = gemmaLaunchArgs(status, t);
        if (!args) return;
        const result = await invoke<string>('start_gemma_sidecar', args);
        console.log('[App] Gemma sidecar autostart:', result);
      } catch (err) {
        console.warn('[App] Gemma sidecar autostart failed (non-fatal):', err);
      }
    })();
    return () => { cancelled = true; };
  }, [appState, user]);

  // Without ONNX Runtime the app opens but cannot make subtitles. Say so
  // before the user finds out in class or downloads the model during setup;
  // the message says how to fix it.
  const started = appState !== 'loading';
  useEffect(() => {
    if (!started) return;
    let shown: number | undefined;
    let cancelled = false;
    void (async () => {
      try {
        const problem = await invoke<string | null>('get_onnx_problem');
        if (!problem) return;
        const { toastService } = await import('./services/toastService');
        if (cancelled) return;
        shown = toastService.show({ message: '現在不能產生字幕', detail: problem, type: 'error', durationMs: 0 });
      } catch (err) {
        console.warn('[App] get_onnx_problem failed (non-fatal):', err);
      }
    })();
    return () => {
      cancelled = true;
      if (shown !== undefined) void import('./services/toastService').then(({ toastService }) => toastService.dismiss(shown!));
    };
  }, [started]);

  // v0.5.2 audit follow-up: surface migration notices to the user.
  // The DB init runs migrations eagerly (e.g. dropping stale embedding
  // vectors on model swaps). Previously those only hit stdout, so users
  // had no way to know their RAG index silently got wiped until they
  // noticed AI 助教 stopped returning relevant passages. Now we drain
  // the in-memory notice queue on app-ready and toast each one.
  useEffect(() => {
    if (appState !== 'ready') return;
    const t = setTimeout(async () => {
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        const notices = await invoke<string[]>('consume_migration_notices');
        if (notices.length > 0) {
          const { toastService } = await import('./services/toastService');
          for (const msg of notices) {
            // `durationMs: 0` → sticky; these are important enough that
            // auto-dismiss would be the wrong default.
            toastService.show({ message: '資料庫遷移通知', detail: msg, type: 'warning', durationMs: 0 });
          }
        }
      } catch (err) {
        console.warn('[App] consume_migration_notices failed (non-fatal):', err);
      }
    }, 2000);
    return () => clearTimeout(t);
  }, [appState]);

  // v0.5.2 + cp75.27: crash-recovery scan + 30-day hard-delete sweep,
  // CHAINED. If the app died mid-recording last session, there's a .pcm
  // file on disk and a DB row stuck at status='recording'. We populate
  // `recoverableSessions` state; `RecoveryPromptModal` renders a proper
  // React UI when there are sessions to resolve. Unmatched audio
  // is preserved because the recovery query only includes this user’s active rows.
  //
  // cp75.27 P1-F — the hard-delete sweep used to run on its own 5s
  // timer, racing the recovery scan. A lecture flagged for recovery at
  // 1.5s but ALSO 30+ days into its `is_deleted = 1` window would get
  // physically purged at 5s, leaving the recovery modal pointing at a
  // ghost row. We now chain: scan → small grace → sweep, in
  // `runBootRecoveryThenSweep`. The grace period replaces the old 5s
  // mark and lets any "interrupted recording" toast paint before the
  // GC toast lands on top.
  useEffect(() => {
    setRecoverableSessions([]);
    if (appState !== 'ready' || !user) return;
    let cancelled = false;

    const runRecoveryScan = async (): Promise<void> => {
      const { recordingRecoveryService } = await import('./services/recordingRecoveryService');
      const scan = await recordingRecoveryService.scan();

      if (cancelled) return;
      const prior = (lecture: { id: string; createdAt?: string }) =>
        isPriorSession(lecture, recordingSessionService.getState());
      const recoverable = scan.recoverable.filter(({ lecture }) => prior(lecture));
      if (recoverable.length > 0) setRecoverableSessions(recoverable);

      // Clean up lecture rows whose audio was never written to
      // disk at all (pre-v0.5.2 sessions, or recordings that crashed
      // before the first 5s flush): flip them to 'completed' silently
      // rather than showing a "recover nothing" dialog.
      //
      // A lecture with no audio AND no subtitles never recorded anything
      // (engine failed to start, or the app died in the first seconds).
      // Calling that 'completed' leaves an empty "finished" lecture in the
      // list, so it goes back to 'draft' (待錄音) and can simply be recorded.
      const interrupted = [];
      const emptied = [];
      for (const lec of scan.lectureOrphansWithoutPcm) {
        try {
          const { invoke } = await import('@tauri-apps/api/core');
          const userId = user.username;
          if (cancelled) return;
          if (!prior(lec)) continue;
          const subtitleCount = await storageService
            .getSubtitles(lec.id)
            .then((subs) => subs.length)
            .catch(() => -1); // unknown → keep the old, conservative behaviour
          if (subtitleCount === 0) {
            await invoke('update_lecture_status', { id: lec.id, status: 'draft', userId });
            emptied.push(lec);
            console.log(`[App] Reset empty zombie lecture ${lec.id} to draft (nothing was recorded)`);
            continue;
          }
          await invoke('update_lecture_status', { id: lec.id, status: 'completed', userId });
          interrupted.push(lec);
          console.log(`[App] Flipped zombie lecture ${lec.id} to completed (no audio on disk)`);
        } catch (err) {
          console.warn(`[App] Failed to reconcile zombie lecture ${lec.id}:`, err);
        }
      }

      if (cancelled) return;
      const emptyNotice = buildEmptyRecordingNotice(emptied);
      if (emptyNotice) {
        toastService.show({ ...emptyNotice, type: 'warning', durationMs: 0 });
      }
      if (emptied.length > 0) {
        window.dispatchEvent(new CustomEvent('classnote-courses-changed'));
      }
      const interruptedNotice = buildInterruptedRecordingNotice(interrupted);
      if (interruptedNotice) {
        toastService.show({
          ...interruptedNotice,
          type: 'warning',
          durationMs: 0,
        });
      }
    };

    // Initial 1.5s delay (legacy first-paint courtesy) before the
    // chain kicks off. After that, runBootRecoveryThenSweep runs the
    // scan, sleeps the grace period, then fires the 30-day GC.
    const t = setTimeout(() => {
      void runBootRecoveryThenSweep({
        runRecoveryScan,
        hardDelete: async (days, userId) => {
          const { invoke } = await import('@tauri-apps/api/core');
          return invoke<string[]>('hard_delete_trashed_older_than', {
            days,
            userId,
          });
        },
        getUserId: () => user.username,
        toast: { info: toastService.info.bind(toastService) },
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        isCancelled: () => cancelled,
      });
    }, 1500);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [appState, user]);

  // S2.9 — restore persisted LLM tasks (summarize / index) from localStorage
  // on launch. If the previous session was killed mid-flight, this puts a
  // 'queued' row back in the tracker tray and fires a single info toast so
  // the user knows the work wasn't lost. Delayed 2s so other boot effects
  // (theme, audio device init, recovery scan) get to run first and the
  // restore toast doesn't pile on top of the migration / interruption ones.
  useEffect(() => {
    if (appState !== 'ready') return;
    const t = setTimeout(() => {
      void taskTrackerService.restoreFromPersistence();
    }, 2000);
    return () => clearTimeout(t);
  }, [appState]);

  const handleSetupComplete = () => {
    setAppState('ready');
  };

  // Show loading screen while checking setup
  if (appState === 'loading') {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-slate-900 to-slate-800">
        <div className="text-white text-center">
          <div className="w-12 h-12 border-4 border-blue-500 border-t-transparent rounded-full animate-spin mx-auto mb-4" />
          <p>正在檢查環境...</p>
        </div>
      </div>
    );
  }

  // Show setup wizard if setup is not complete
  if (appState === 'setup') {
    // Toasts must be visible here too: saving an API key in the wizard can
    // warn that the system credential store is unavailable (#167).
    return <><FirstRunTitleBar /><SetupWizard onComplete={handleSetupComplete} /><ToastContainer /></>;
  }

  return (
    <ErrorBoundary>
      <ReadyApp onRequestClose={onRequestClose} />
      <RecoveryPromptModal
        sessions={recoverableSessions}
        onSessionResolved={(id) =>
          setRecoverableSessions((prev) => prev.filter((s) => s.lectureId !== id))
        }
        onAllResolved={() => setRecoverableSessions([])}
      />
      <ToastContainer />
      <RecordingStorageAlert />
      <ConfirmDialog />
      <RecordingSafetyPrompt />
    </ErrorBoundary>
  );
}

export default App;
