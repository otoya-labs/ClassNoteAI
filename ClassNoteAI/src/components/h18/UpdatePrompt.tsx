import { createContext, useContext, useEffect, useRef, useState, type MutableRefObject, type ReactNode } from 'react';
import { authService } from '../../services/authService';
import { recordingSessionService, type RecordingSessionState } from '../../services/recordingSessionService';
import { storageService } from '../../services/storageService';
import type { UpdateInfo } from '../../services/updateService';
import { REPOSITORY_URL } from '../../utils/projectLinks';
import { updateFailureMessage } from '../../utils/updateMessage';
import styles from './UpdatePrompt.module.css';

const ManualCheck = createContext<(result?: UpdateInfo) => void>(() => {});
export const useUpdatePrompt = () => useContext(ManualCheck);

export function updateDownloadUrl(version?: string) {
    return version
        ? `${REPOSITORY_URL}/releases/tag/v${encodeURIComponent(version)}`
        : `${REPOSITORY_URL}/releases`;
}

type Preferences = { autoCheck?: boolean; autoDownload?: boolean; autoInstall?: boolean; channel?: string };
const signedOutPreference = 'classnote.updates.signedOut';
export function autoInstallEnabled(settings?: Preferences) {
    return settings?.autoCheck !== false && settings?.autoDownload !== false && settings?.autoInstall !== false;
}

// A signed-out launch reads the anonymous settings bucket. Keep an opt-out
// across logout without disclosing a username or reusing a prerelease channel.
export function rememberUpdatePreference(settings: Preferences) {
    try {
        if (autoInstallEnabled(settings)) localStorage.removeItem(signedOutPreference);
        else localStorage.setItem(signedOutPreference, settings.autoCheck === false ? 'off' : 'manual');
    } catch { /* The account preference is still stored in SQLite. */ }
}

async function startupPreferences(): Promise<Preferences> {
    const user = authService.getUser()?.username;
    const updates: Preferences = (await storageService.getAppSettings())?.updates ?? {};
    if (user !== authService.getUser()?.username) return { autoInstall: false };
    if (user) {
        if (!autoInstallEnabled(updates)) rememberUpdatePreference(updates);
        return updates;
    }
    const previous = localStorage.getItem(signedOutPreference);
    if (previous === 'off') return { autoCheck: false };
    if (previous === 'manual') return { ...updates, autoInstall: false };
    return updates;
}

type Session = Pick<RecordingSessionState, 'status' | 'stopPhase'>;
function blocked(state: Session) {
    return state.stopPhase === 'failed' || (state.status !== 'idle' && state.status !== 'stopped');
}

type InstallLock = MutableRefObject<boolean>;
const inputs = ['keydown', 'pointerdown', 'mousedown', 'touchstart', 'input', 'wheel', 'click'];

export function UpdateProvider({ children, installing }: { children: ReactNode; installing: InstallLock }) {
    const [offer, setOffer] = useState<{ result: UpdateInfo; startup: boolean } | null>(null);
    const [session, setSession] = useState<Session>(() => recordingSessionService.getState());
    const manual = useRef(false);
    const eligible = useRef(true);
    const [unattended, setUnattended] = useState(true);

    // Once work starts, returning to idle must never restart the countdown.
    const cancelCountdown = () => {
        if (!eligible.current) return;
        eligible.current = false;
        setUnattended(false);
    };

    useEffect(() => {
        const originalUser = authService.getUser()?.username;
        const unsubscribe = authService.subscribe(user => {
            if (user?.username !== originalUser) cancelCountdown();
        });
        const watchRecording = (state: Session) => {
            if (state.status !== 'idle' || state.stopPhase === 'failed') cancelCountdown();
            setSession(prev => prev.status === state.status && prev.stopPhase === state.stopPhase
                ? prev : { status: state.status, stopPhase: state.stopPhase });
        };
        watchRecording(recordingSessionService.getState());
        const stopWatching = recordingSessionService.subscribe(watchRecording);
        inputs.forEach(type => window.addEventListener(type, cancelCountdown, true));
        return () => {
            unsubscribe();
            stopWatching();
            inputs.forEach(type => window.removeEventListener(type, cancelCountdown, true));
        };
    }, []);

    useEffect(() => {
        if (import.meta.env.DEV) return;
        let cancelled = false;
        const check = async () => {
            try {
                if (manual.current || (await startupPreferences()).autoCheck === false) return;
                const { updateService } = await import('../../services/updateService');
                if (cancelled || manual.current) return;
                const result = await updateService.checkForUpdates();
                if (cancelled || manual.current || !result.available) return;
                const settings = await startupPreferences();
                if (cancelled || manual.current || settings.autoCheck === false) return;
                if (result.channel && result.channel !== (settings.channel ?? 'stable')) return;
                if (!autoInstallEnabled(settings)) cancelCountdown();
                setOffer({ result, startup: true });
            } catch (err) {
                console.warn('[App] 檢查更新失敗', err);
            }
        };
        const timer = setTimeout(() => void check(), 3000);
        return () => { cancelled = true; clearTimeout(timer); };
    }, []);

    return (
        <ManualCheck.Provider value={(result) => {
            manual.current = true;
            cancelCountdown();
            if (result?.available && !installing.current) setOffer({ result, startup: false });
        }}>
            {children}
            {offer && (
                <UpdatePrompt {...offer} installing={installing} onDismiss={() => setOffer(null)}
                    session={session} onSession={setSession} unattended={unattended} eligible={eligible} />
            )}
        </ManualCheck.Provider>
    );
}

function UpdatePrompt({ result, startup, installing, onDismiss, session, onSession, unattended, eligible }: {
    result: UpdateInfo;
    startup: boolean;
    installing: InstallLock;
    onDismiss: () => void;
    session: Session;
    onSession: (value: Session) => void;
    unattended: boolean;
    eligible: MutableRefObject<boolean>;
}) {
    const dialog = useRef<HTMLDialogElement>(null);
    const [busy, setBusy] = useState(false);
    const [seconds, setSeconds] = useState(10);
    const [percentage, setPercentage] = useState<number>();
    const [error, setError] = useState('');
    const recording = blocked(session);
    const deferred = startup && recording && session.stopPhase !== 'failed' && !busy;
    const countdown = startup && unattended && !busy && !error && session.status === 'idle' && !recording && seconds > 0;

    useEffect(() => {
        const el = dialog.current;
        if (!el || deferred) return;
        // A native modal makes the rest of the webview inert, including keyboard focus.
        el.showModal();
        return () => el.close();
    }, [deferred]);

    const install = async (automatic: boolean) => {
        if (installing.current || !result.version) return;
        if (automatic) {
            try {
                const settings = await startupPreferences();
                if (!autoInstallEnabled(settings) || (result.channel && result.channel !== (settings.channel ?? 'stable'))) return;
            } catch { return; }
            if (!dialog.current?.open || !eligible.current || installing.current) return;
        }
        const current = recordingSessionService.getState();
        if (blocked(current) || (automatic && current.status !== 'idle')) {
            onSession({ status: current.status, stopPhase: current.stopPhase });
            return;
        }
        installing.current = true;
        setBusy(true);
        setError('');
        setPercentage(undefined);
        try {
            const { updateService } = await import('../../services/updateService');
            const latest = recordingSessionService.getState();
            if (blocked(latest) || (automatic && (!eligible.current || latest.status !== 'idle'))) {
                onSession({ status: latest.status, stopPhase: latest.stopPhase });
                throw new Error('已取消安裝。');
            }
            await updateService.downloadAndInstall(({ percentage, total }) =>
                setPercentage(total > 0 ? percentage : undefined), result);
            // The native installer will close or restart this process. Keep the lock until then.
        } catch (err) {
            installing.current = false;
            setBusy(false);
            setError(updateFailureMessage(err));
        }
    };

    useEffect(() => {
        if (!countdown) return;
        let remaining = 10;
        const timer = setInterval(() => {
            setSeconds(--remaining);
            if (remaining === 0) {
                clearInterval(timer);
                void install(true);
            }
        }, 1000);
        return () => clearInterval(timer);
    }, [countdown]);

    const openDownload = async () => {
        try {
            const { openUrl } = await import('@tauri-apps/plugin-opener');
            await openUrl(updateDownloadUrl(result.version));
        } catch {
            setError('無法開啟下載頁，請確認預設瀏覽器設定。');
        }
    };

    if (deferred) return null;
    return (
        <dialog ref={dialog} className={styles.prompt} aria-labelledby="update-title"
            onKeyDown={(event) => event.stopPropagation()}
            onCancel={(event) => {
                event.preventDefault();
                if (!installing.current) onDismiss();
            }}>
            <h2 id="update-title">更新 ClassNoteAI{result.version && ` 至 v${result.version}`}</h2>
            {busy ? (
                <div role="status">
                    <p>{percentage !== undefined && percentage >= 100 ? '正在驗證並安裝更新…'
                        : `正在下載更新${percentage === undefined ? '…' : ` ${percentage}%`}`}</p>
                    <progress aria-label="更新進度" max={100} value={percentage} />
                    <p>程式將重新啟動，請保持視窗開啟。</p>
                </div>
            ) : (
                <>
                    {!error && <p>{countdown ? `${seconds} 秒後自動下載並安裝，完成後程式將重新啟動。` : '安裝後程式會重新啟動。請先儲存工作。'}</p>}
                    {recording && <p role="status">請先結束錄音並完成儲存，再安裝更新。</p>}
                    {error && <p role="alert" className={styles.error}>{error}</p>}
                    <div className={styles.actions}>
                        <button type="button" onClick={onDismiss}>稍後再說</button>
                        <button type="button" onClick={openDownload}>手動下載</button>
                        <button type="button" className={styles.primary} disabled={recording || !result.version}
                            onClick={() => void install(false)}>{countdown ? '立即安裝' : '下載並安裝'}</button>
                    </div>
                </>
            )}
        </dialog>
    );
}
