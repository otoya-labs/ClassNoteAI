import { createContext, useContext, useEffect, useRef, useState, type MutableRefObject, type ReactNode } from 'react';
import { recordingSessionService, type RecordingSessionState } from '../../services/recordingSessionService';
import { storageService } from '../../services/storageService';
import type { UpdateInfo } from '../../services/updateService';
import { REPOSITORY_URL } from '../../utils/projectLinks';
import styles from './UpdatePrompt.module.css';

const ManualCheck = createContext<(result?: UpdateInfo) => void>(() => {});
export const useUpdatePrompt = () => useContext(ManualCheck);

export function updateDownloadUrl(version?: string) {
    return version
        ? `${REPOSITORY_URL}/releases/tag/v${encodeURIComponent(version)}`
        : `${REPOSITORY_URL}/releases`;
}

function blocked(state: RecordingSessionState) {
    if (state.status === 'idle') return false;
    return state.status !== 'stopped' || state.stopPhase === 'failed';
}

type InstallLock = MutableRefObject<boolean>;

export function UpdateProvider({ children, installing }: { children: ReactNode; installing: InstallLock }) {
    const [offer, setOffer] = useState<{ result: UpdateInfo; automatic: boolean } | null>(null);
    const manual = useRef(false);

    useEffect(() => {
        let cancelled = false;
        const check = async () => {
            try {
                if (manual.current || (await storageService.getAppSettings())?.updates?.autoCheck === false) return;
                const { updateService } = await import('../../services/updateService');
                if (cancelled || manual.current) return;
                const result = await updateService.checkForUpdates();
                if (cancelled || manual.current || !result.available) return;
                // A channel switch or disabling startup checks can race the network request.
                const settings = (await storageService.getAppSettings())?.updates;
                if (settings?.autoCheck === false || (result.channel && result.channel !== (settings?.channel ?? 'stable'))) return;
                if (!cancelled && !manual.current) setOffer({ result, automatic: true });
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
            if (result?.available && !installing.current) setOffer({ result, automatic: false });
        }}>
            {children}
            {offer && (
                <UpdatePrompt {...offer} installing={installing} onDismiss={() => setOffer(null)} />
            )}
        </ManualCheck.Provider>
    );
}

function UpdatePrompt({ result, automatic, installing, onDismiss }: {
    result: UpdateInfo;
    automatic: boolean;
    installing: InstallLock;
    onDismiss: () => void;
}) {
    const dialog = useRef<HTMLDialogElement>(null);
    const [busy, setBusy] = useState(false);
    const [recording, setRecording] = useState(() => blocked(recordingSessionService.getState()));
    const [percentage, setPercentage] = useState<number>();
    const [error, setError] = useState('');
    const deferred = automatic && recording && !busy;

    useEffect(() => recordingSessionService.subscribe((state) => setRecording(blocked(state))), []);
    useEffect(() => {
        const el = dialog.current;
        if (!el || deferred) return;
        // A native modal makes the rest of the webview inert, including keyboard focus.
        el.showModal();
        return () => el.close();
    }, [deferred]);

    const install = async () => {
        if (installing.current || !result.version) return;
        if (blocked(recordingSessionService.getState())) {
            setRecording(true);
            return;
        }
        installing.current = true;
        setBusy(true);
        setError('');
        setPercentage(undefined);
        try {
            const { updateService } = await import('../../services/updateService');
            if (blocked(recordingSessionService.getState())) throw new Error('請先完成並儲存錄音。');
            await updateService.downloadAndInstall(({ percentage, total }) => setPercentage(total > 0 ? percentage : undefined), result);
            // The native installer will close or restart this process. Keep the lock until then.
        } catch (err) {
            installing.current = false;
            setBusy(false);
            setError('更新失敗，請重試或手動下載。' + (err instanceof Error ? err.message : String(err)));
        }
    };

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
                    <p>安裝後程式會重新啟動。請先儲存工作。</p>
                    {recording && <p role="status">請先結束錄音並完成儲存，再安裝更新。</p>}
                    {error && <p role="alert" className={styles.error}>{error}</p>}
                    <div className={styles.actions}>
                        <button type="button" onClick={onDismiss}>稍後再說</button>
                        <button type="button" onClick={openDownload}>手動下載</button>
                        <button type="button" className={styles.primary} disabled={recording || !result.version}
                            onClick={install}>下載並安裝</button>
                    </div>
                </>
            )}
        </dialog>
    );
}
