/**
 * Setup Wizard Component
 * 
 * First-run setup wizard for detecting and installing dependencies.
 */

import { useState, useCallback, useRef } from 'react';
import { credentialStoreName } from '../services/llm/keyStore';
import {
    CheckCircle,
    XCircle,
    AlertTriangle,
    Download,
    Loader2,
    ArrowRight,
    RefreshCw,
    Zap,
    Mic,
    Languages,
    HardDrive,
} from 'lucide-react';
import { setupService, type HardwareInfo } from '../services/setupService';
import { consentService } from '../services/consentService';
import AIProviderSettings from './AIProviderSettings';
import { LOCAL_PROVIDER_ID } from '../services/llm/providers/local-openai';
import {
    SetupStatus,
    Requirement,
    Progress,
    isInstalled,
    isOutdated,
    isError,
    getProgressPercentage
} from '../types/setup';
import './SetupWizard.css';

interface SetupWizardProps {
    onComplete: () => void;
}

type WizardStep =
    | 'welcome'
    | 'language'
    | 'ai-provider'   // Local or cloud AI, or skip
    | 'ai-config'     // Configure the chosen provider
    | 'recording-consent'
    | 'canvas-integration' // v0.7.x: optional Canvas LMS calendar integration
    | 'checking'
    | 'gpu-check'
    | 'review'
    | 'installing'
    | 'complete';

/**
 * cp75.23 — extracted out of the inline IIFE in the JSX so tests can pin
 * the contract. The list drives the dot indicator at the top of the
 * wizard; `'ai-config'` is intentionally absent because the user
 * experience is "one thing" (configure an LLM) split across two screens
 * for viewport reasons (collapsed onto the `'ai-provider'` dot).
 *
 * Finding 6.2 fix: `'canvas-integration'` was missing here, so when the
 * wizard rendered that step the indicator showed no active dot and the
 * `done` colouring on later dots mis-aligned. Slotted between
 * `'recording-consent'` and `'checking'` to match the runtime flow:
 *   recording-consent → canvas-integration → checkRequirements()
 *                                            └─ setStep('checking')
 */
export const SETUP_VISUAL_STEPS: WizardStep[] = [
    'welcome',
    'language',
    'ai-provider',
    'recording-consent',
    'canvas-integration',
    'checking',
    'gpu-check',
    'review',
    'installing',
    'complete',
];

const TRANSLATION_MODEL_ID = 'translation_model';

/** 851 → "851 MB", 2374 → "2.5 GB" (decimal GB, matching the settings page). */
function formatDownloadSize(mb: number): string {
    if (mb < 1000) return `${mb} MB`;
    return `${((mb * 1024 * 1024) / 1_000_000_000).toFixed(1)} GB`;
}

/** Start the bundled translation server for the model that was just
 *  installed. Never fatal: setup still finishes, and the app retries on its
 *  next launch. */
async function startLocalTranslation(): Promise<void> {
    try {
        const { invoke } = await import('@tauri-apps/api/core');
        const { gemmaLaunchArgs } = await import('../services/gemmaSidecar');
        const status = await invoke<Parameters<typeof gemmaLaunchArgs>[0]>('get_gemma_status');
        if (status?.sidecar_running) return;
        const args = gemmaLaunchArgs(status);
        if (args) await invoke<string>('start_gemma_sidecar', args);
    } catch (err) {
        console.warn('[SetupWizard] could not start local translation (non-fatal):', err);
    }
}

export default function SetupWizard({ onComplete }: SetupWizardProps) {
    const [step, setStep] = useState<WizardStep>('welcome');
    const [status, setStatus] = useState<SetupStatus | null>(null);
    const [error, setError] = useState<string | null>(null);
    // Optional downloads the user ticked on the review step (none by default).
    const [selectedOptional, setSelectedOptional] = useState<string[]>([]);
    const [progressMap, setProgressMap] = useState<Record<string, Progress>>({});
    const [isInstalling, setIsInstalling] = useState(false);
    const cancelRequested = useRef(false);

    // Nemotron streaming currently accepts English speech only.
    const [targetLang, setTargetLang] = useState<string>('zh-TW');
    // v0.5.2: wizard LLM steps. `selectedProviderId` is null on ai-provider
    // until the user picks a card; once set, we advance to ai-config and
    // pass it as `forceProviderId` to AIProviderSettings so the user only
    // sees the picked provider's config form (not both). Splitting these
    // into two steps was a review fix — the combined step overflowed the
    // wizard container and the "Continue" button got clipped off-screen.
    const [selectedProviderId, setSelectedProviderId] = useState<string | null>(null);
    const [consentChecked, setConsentChecked] = useState(false);
    const [consentError, setConsentError] = useState<string | null>(null);

    const [hardwareInfo, setHardwareInfo] = useState<HardwareInfo[]>([]);

    // v0.7.x: Canvas Calendar RSS URL captured on the optional
    // `canvas-integration` step. Saved into AppSettings on transition.
    const [canvasCalendarRssDraft, setCanvasCalendarRssDraft] = useState('');
    const [canvasIntegrationError, setCanvasIntegrationError] = useState<string | null>(null);
    const [canvasIntegrationBusy, setCanvasIntegrationBusy] = useState(false);

    const checkRequirements = useCallback(async () => {
        setStep('checking');
        setError(null);

        try {
            const setupStatus = await setupService.checkStatus();
            setStatus(setupStatus);
            // Driver information is optional. A failed probe must not block setup.
            try {
                setHardwareInfo(await setupService.getHardwareInfo());
            } catch {
                setHardwareInfo([]);
            }
            setStep('gpu-check');
        } catch (err) {
            setError(`環境檢查失敗: ${err}`);
            setStep('review');
        }
    }, []);

    const finishSetup = useCallback(async () => {
        try {
            await setupService.markComplete();
            setStep('complete');
        } catch (err) {
            setError(`無法完成設置：${err}`);
            setStep('review');
        }
    }, []);

    const continueFromGpuCheck = useCallback(async () => {
        if (status?.is_complete) {
            await finishSetup();
        } else {
            setStep('review');
        }
    }, [status, finishSetup]);

    const advanceToRecordingConsent = useCallback(async () => {
        const state = await consentService.getRecordingConsentState();
        if (state.acknowledged) {
            await checkRequirements();
            return;
        }
        setConsentChecked(false);
        setConsentError(null);
        setStep('recording-consent');
    }, [checkRequirements]);

    // Start installation
    const startInstallation = useCallback(async () => {
        if (!status) return;

        cancelRequested.current = false;
        setStep('installing');
        setIsInstalling(true);
        setError(null);

        // Get IDs of requirements to install
        const idsToInstall = setupService.getAllMissingIds(status, selectedOptional);

        // Initialize progress for all tasks
        const initialProgress: Record<string, Progress> = {};
        idsToInstall.forEach(id => {
            const req = status.requirements.find(r => r.id === id);
            initialProgress[id] = {
                task_id: id,
                task_name: req?.name || id,
                status: 'Pending',
                current: 0,
                total: 100,
                speed_bps: null,
                eta_seconds: null,
                message: null
            };
        });
        setProgressMap(initialProgress);

        let unlisten: (() => void) | undefined;
        try {
            unlisten = await setupService.onProgress((progress) => {
                setProgressMap(prev => ({ ...prev, [progress.task_id]: progress }));
            });
            if (cancelRequested.current) return;
            await setupService.startInstallation(idsToInstall);
            // The translation model was just installed on request: bring the
            // local translation service up now, so the first recording already
            // has Chinese subtitles without a trip to the settings page.
            if (!cancelRequested.current && idsToInstall.includes(TRANSLATION_MODEL_ID)) {
                await startLocalTranslation();
            }
            if (!cancelRequested.current) await finishSetup();
        } catch (err) {
            if (!cancelRequested.current) setError(`安裝失敗：${err}`);
            setStep('review');
        } finally {
            if (cancelRequested.current) setStep('review');
            setIsInstalling(false);
            unlisten?.();
        }
    }, [status, selectedOptional, finishSetup]);

    // Wait for the installer to exit before offering a retry. Starting a
    // second download early would reset the first one's cancellation flag.
    const cancelInstallation = useCallback(async () => {
        cancelRequested.current = true;
        try {
            await setupService.cancelInstallation();
        } catch (err) {
            setError(`無法取消安裝：${err}`);
        }
    }, []);

    // Get icon for requirement category
    const getCategoryIcon = (category: string) => {
        switch (category) {
            case 'System':
                return <HardDrive className="w-5 h-5" />;
            case 'Model':
                return <Zap className="w-5 h-5" />;
            default:
                return <Zap className="w-5 h-5" />;
        }
    };

    // Get status icon for requirement
    const getStatusIcon = (req: Requirement) => {
        if (isInstalled(req.status)) {
            return <CheckCircle className="w-5 h-5 text-green-500" />;
        }
        if (isOutdated(req.status)) {
            return <AlertTriangle className="w-5 h-5 text-yellow-500" />;
        }
        if (isError(req.status)) {
            return <XCircle className="w-5 h-5 text-red-500" />;
        }
        // Not installed
        if (req.is_optional) {
            return <AlertTriangle className="w-5 h-5 text-gray-400" />;
        }
        return <XCircle className="w-5 h-5 text-red-500" />;
    };

    // Render welcome step
    const renderWelcome = () => (
        <div className="setup-step welcome-step">
            <div className="setup-icon-container">
                <div className="setup-icon">
                    <Languages className="w-16 h-16 text-blue-500" />
                </div>
            </div>

            <h1 className="setup-title">歡迎使用 ClassNoteAI</h1>
            <p className="setup-description">
                智能課堂筆記助手，支援即時語音轉錄、自動翻譯與 AI 摘要
            </p>

            <div className="feature-cards">
                <div className="feature-card">
                    <Mic className="feature-icon" />
                    <h3>語音轉錄</h3>
                    <p>使用 Nemotron 在本機即時轉錄英語課程</p>
                </div>
                <div className="feature-card">
                    <Languages className="feature-icon" />
                    <h3>自動翻譯</h3>
                    <p>選用翻譯功能時，請另行設定翻譯模型或服務</p>
                </div>
                <div className="feature-card">
                    <Zap className="feature-icon" />
                    <h3>智能摘要</h3>
                    <p>設定本機或雲端 AI 後，產生課堂重點與筆記</p>
                </div>
            </div>

            <p className="setup-note">
                首次使用需要下載必要的 AI 模型，請確保網路連線穩定。
            </p>

            <button className="setup-button primary" onClick={() => setStep('language')}>
                開始設置 <ArrowRight className="w-5 h-5" />
            </button>
        </div>
    );

    // Render language step (v0.5.1)
    const renderLanguage = () => (
        <div className="setup-step welcome-step">
            <div className="setup-icon-container">
                <div className="setup-icon">
                    <Languages className="w-16 h-16 text-green-500" />
                </div>
            </div>

            <h2 className="setup-subtitle">選擇語言</h2>
            <p className="setup-description">
                即時轉錄目前只支援英語。請選擇翻譯的目標語言。
                預設使用本機模型，可在「個人頁 → 翻譯」關閉自動翻譯。
                若選擇 Google，字幕文字會傳給 Google，即使未填 API 金鑰也會傳送。
            </p>

            <div className="w-full max-w-md mx-auto mt-6 mb-4 flex flex-col gap-4 text-left">
                <label className="block">
                    <span className="block text-sm font-medium mb-1.5">
                        目標語言
                    </span>
                    <select
                        value={targetLang}
                        onChange={(e) => setTargetLang(e.target.value)}
                        className="setup-select"
                    >
                        <option value="zh-TW">繁體中文 (Traditional Chinese)</option>
                        <option value="zh-CN">簡體中文 (Simplified Chinese)</option>
                        <option value="en">English</option>
                        <option value="ja">日本語 (Japanese)</option>
                        <option value="ko">한국어 (Korean)</option>
                    </select>
                </label>
            </div>

            <button
                className="setup-button primary"
                onClick={async () => {
                    // Persist the pair to AppSettings before moving on so
                    // transcriptionService reads it when a lecture starts.
                    try {
                        const { storageService } = await import('../services/storageService');
                        const existing = (await storageService.getAppSettings()) || ({} as any);
                        await storageService.saveAppSettings({
                            ...existing,
                            translation: {
                                ...(existing.translation || {}),
                                source_language: 'en',
                                target_language: targetLang,
                            },
                        });
                    } catch (e) {
                        console.warn('[SetupWizard] Could not persist language pair:', e);
                    }
                    // v0.5.2: route to the AI provider-pick step next, not
                    // straight into environment checks. Users can still
                    // skip AI config there.
                    setStep('ai-provider');
                }}
            >
                繼續 <ArrowRight className="w-5 h-5" />
            </button>
        </div>
    );

    // Keep selection separate so the setup form has room on small screens.
    const renderAIProvider = () => {
        const PROVIDERS = [
            {
                id: LOCAL_PROVIDER_ID,
                title: '本機 AI',
                tagline: '連接本機服務或 SSH 通道',
                caveat: '使用相容 OpenAI 的 API，無需金鑰',
            },
            {
                id: 'github-models',
                title: 'GitHub Models',
                tagline: '使用你的 GitHub PAT（Copilot Pro / Business / Enterprise 訂閱包含額度）',
                caveat: '需要 scope: models:read 的 fine-grained token',
            },
            {
                id: 'chatgpt-oauth',
                title: 'ChatGPT Subscription',
                tagline: '用你的 ChatGPT Plus / Pro / Enterprise 帳號登入（非官方管道 — Codex 流程）',
                caveat: '第一次登入會開一個瀏覽器 OAuth 視窗',
            },
        ];

        return (
            <div className="setup-step welcome-step">
                <div className="setup-icon-container">
                    <div className="setup-icon">
                        <Zap className="w-16 h-16 text-purple-500" />
                    </div>
                </div>
                <h2 className="setup-subtitle">設定 AI 服務（可選）</h2>
                <p className="setup-description">
                    錄音和英語轉錄可直接使用。摘要和問答會將相關課堂文字送到選定的服務。
                    也可以跳過，之後到「個人頁 → AI 服務」設定。
                </p>

                <div className="w-full max-w-md mx-auto my-4 flex flex-col gap-3 text-left">
                    {PROVIDERS.map((p) => (
                        <button
                            key={p.id}
                            onClick={() => {
                                setSelectedProviderId(p.id);
                                setStep('ai-config');
                            }}
                            className="group p-4 rounded-lg border border-[var(--h18-border)] hover:border-blue-400 transition-colors text-left"
                        >
                            <div className="flex items-start justify-between gap-3">
                                <div className="flex-1 min-w-0">
                                    <div className="font-semibold">{p.title}</div>
                                    <div className="text-xs text-[var(--h18-text-mid)] mt-1">{p.tagline}</div>
                                    <div className="text-xs text-[var(--h18-text-mid)] mt-1">{p.caveat}</div>
                                </div>
                                <ArrowRight className="w-4 h-4 group-hover:text-blue-400 group-hover:translate-x-0.5 transition-transform flex-shrink-0 mt-1" />
                            </div>
                        </button>
                    ))}
                </div>

                <div className="setup-actions">
                    <button
                        className="setup-button secondary"
                        onClick={advanceToRecordingConsent}
                    >
                        跳過此步驟 <ArrowRight className="w-4 h-4" />
                    </button>
                </div>
            </div>
        );
    };

    // The provider form advances only after the selection has been saved.
    const renderAIConfig = () => (
        <div className="setup-step welcome-step">
            <div className="setup-icon-container">
                <div className="setup-icon">
                    <Zap className="w-16 h-16 text-purple-500" />
                </div>
            </div>
            <h2 className="setup-subtitle">
                設定 {selectedProviderId === LOCAL_PROVIDER_ID ? '本機 AI'
                    : selectedProviderId === 'chatgpt-oauth' ? 'ChatGPT' : 'GitHub Models'}
            </h2>
            <p className="setup-description">
                {selectedProviderId === LOCAL_PROVIDER_ID
                    ? '輸入網址並按「讀取模型」。選好模型後，可按「測試對話」確認能收到回覆。'
                    : selectedProviderId === 'chatgpt-oauth'
                    ? '完成瀏覽器授權後，點「繼續」。'
                    : `輸入 GitHub 個人存取權杖，再按「儲存並繼續」。權杖會存放在${credentialStoreName()}，向 GitHub 發出請求時用來驗證身分。`}
            </p>

            <div className="w-full max-w-lg mx-auto my-4 text-left">
                {selectedProviderId && (
                    <AIProviderSettings
                        forceProviderId={selectedProviderId}
                        wizard={{
                            back: () => {
                                setSelectedProviderId(null);
                                setStep('ai-provider');
                            },
                            next: advanceToRecordingConsent,
                        }}
                    />
                )}
            </div>
        </div>
    );

    const renderRecordingConsent = () => (
        <div className="setup-step welcome-step">
            <div className="setup-icon-container">
                <div className="setup-icon">
                    <Mic className="w-16 h-16 text-amber-400" />
                </div>
            </div>

            <h2 className="setup-subtitle">錄音與隱私提醒</h2>
            <p className="setup-description">
                ClassNoteAI 會把錄音與筆記留在你的電腦上，但<strong>錄音行為本身</strong>仍可能受到
                老師、同學、校規與所在地法律限制。
            </p>

            <div className="w-full max-w-lg mx-auto my-4 rounded-xl border border-amber-400/20 bg-amber-500/10 p-4 text-left text-sm space-y-3">
                <p>開始錄音前，請你自行確認：</p>
                <ul className="list-disc pl-5 space-y-1">
                    <li>是否已取得課堂錄音所需的同意</li>
                    <li>是否符合學校政策、課程規範與當地法律</li>
                    <li>若內容包含第三人聲音，是否涉及隱私或個資風險</li>
                </ul>
                <p className="text-[var(--h18-text-mid)]">
                    這項確認只會儲存在本機。首次錄音時，請另行允許 ClassNoteAI 使用麥克風。
                </p>
            </div>

            <label className="w-full max-w-lg mx-auto flex items-start gap-3 rounded-lg border border-[var(--h18-border)] px-4 py-3 text-left cursor-pointer">
                <input
                    type="checkbox"
                    checked={consentChecked}
                    onChange={(e) => {
                        setConsentChecked(e.target.checked);
                        if (e.target.checked) setConsentError(null);
                    }}
                    className="setup-consent-checkbox"
                />
                <span className="text-sm">
                    我了解錄音前須取得必要的同意，並遵守相關規定。
                </span>
            </label>

            {consentError && (
                <div className="setup-error">
                    <AlertTriangle className="w-5 h-5" />
                    {consentError}
                </div>
            )}

            <div className="setup-actions">
                <button
                    className="setup-button secondary"
                    onClick={() => setStep(selectedProviderId ? 'ai-config' : 'ai-provider')}
                >
                    返回
                </button>
                <button
                    className="setup-button primary"
                    onClick={async () => {
                        if (!consentChecked) {
                            setConsentError('請先勾選同意與理解，才能繼續。');
                            return;
                        }
                        await consentService.acknowledgeRecordingConsent();
                        setStep('canvas-integration');
                    }}
                >
                    繼續 <ArrowRight className="w-5 h-5" />
                </button>
            </div>
        </div>
    );

    // v0.7.x: Render Canvas integration step (optional)
    //
    // cp75.26 P1-E — rollback the Canvas URL save when checkRequirements
    // throws AFTER the save committed. Without rollback, the URL stays
    // persisted but the wizard is stuck on the same step with no clear
    // recovery (the user retries → second save layered on top, no signal
    // that the previous attempt half-succeeded).
    //
    // Rollback strategy: snapshot the prior AppSettings BEFORE the save.
    // On any post-save failure, write the snapshot back. We also surface
    // a toast so the user sees something happened — the inline error box
    // alone is easy to miss when the wizard transitions states quickly.
    const saveCanvasCalendarRssAndContinue = async (skipped: boolean) => {
        setCanvasIntegrationBusy(true);
        setCanvasIntegrationError(null);

        // Snapshot prior settings up-front so the catch path can rollback
        // even if `storageService` lazy-import or `getAppSettings()` is
        // the thing that throws. `null` is a valid snapshot (means: no
        // settings existed before this attempt — rollback path will
        // delete-by-saving-default if we ever need it; for now we just
        // skip the rollback write in that branch since nothing was
        // committed to overwrite).
        let original: Awaited<
            ReturnType<typeof import('../services/storageService').storageService.getAppSettings>
        > | null = null;
        let didSave = false;
        let storageServiceRef:
            | typeof import('../services/storageService').storageService
            | null = null;

        try {
            if (!skipped && canvasCalendarRssDraft.trim()) {
                const { allowSite } = await import('../services/siteAccess');
                await allowSite(canvasCalendarRssDraft.trim(), 'feed');
                // Save URL into AppSettings.integrations.canvas.calendar_rss
                const { storageService } = await import('../services/storageService');
                storageServiceRef = storageService;
                original = await storageService.getAppSettings();

                const cur = original || {
                    server: { url: '', port: 0, enabled: false },
                    audio: { sample_rate: 48000, chunk_duration: 5 },
                    subtitle: {
                        font_size: 16,
                        font_color: '#fff',
                        background_opacity: 0.6,
                        position: 'bottom',
                        display_mode: 'both',
                    },
                    theme: 'light',
                };
                const next = {
                    ...cur,
                    integrations: {
                        ...(cur.integrations || {}),
                        canvas: {
                            ...(cur.integrations?.canvas || {}),
                            calendar_rss: canvasCalendarRssDraft.trim(),
                        },
                    },
                };
                await storageService.saveAppSettings(next as any);
                didSave = true;
                window.dispatchEvent(new CustomEvent('classnote-settings-changed'));
            }
            await checkRequirements();
        } catch (err) {
            console.error('[SetupWizard] save canvas integration failed:', err);

            // cp75.26 — rollback the URL save so the user can retry without
            // leaving stale Canvas state in DB. Only attempt rollback if
            // (a) we actually committed a save AND (b) we have a snapshot
            // of prior settings (original !== null). Inner try/catch so a
            // rollback failure doesn't mask the original error.
            if (didSave && original && storageServiceRef) {
                try {
                    await storageServiceRef.saveAppSettings(original as any);
                    window.dispatchEvent(
                        new CustomEvent('classnote-settings-changed'),
                    );
                } catch (rollbackErr) {
                    console.warn(
                        '[SetupWizard] Canvas URL rollback failed:',
                        rollbackErr,
                    );
                }
            }

            // Surface a toast on top of the inline error box. Lazy-import
            // toastService to keep wizard cold-start light.
            try {
                const { toastService } = await import('../services/toastService');
                toastService.error(
                    '校曆 / RSS 整合驗證失敗，已還原設定',
                    String((err as Error)?.message ?? err),
                );
            } catch {
                /* toast unavailable — inline error is the fallback */
            }

            setCanvasIntegrationError(
                (err as Error)?.message || '儲存失敗 — 請查看 console。',
            );
            setCanvasIntegrationBusy(false);
        }
    };

    const renderCanvasIntegration = () => (
        <div className="setup-step welcome-step">
            <h2 className="setup-subtitle">整合 Canvas (可選)</h2>
            <p className="setup-description">
                若學校使用 Canvas，可先儲存行事曆連結，再到「個人頁 → 整合」讀取並配對課程。
                <br />
                也可以先跳過，之後再設定。
            </p>

            <div style={{ marginTop: 18, width: '100%', maxWidth: 480 }}>
                <label htmlFor="setup-canvas-feed"
                    style={{
                        fontSize: 11,
                        letterSpacing: '0.08em',
                        fontWeight: 700,
                        color: 'var(--h18-text-mid)',
                        fontFamily: 'monospace',
                        textTransform: 'uppercase',
                        display: 'block',
                        marginBottom: 6,
                    }}
                >
                    Canvas 行事曆連結
                </label>
                <input
                    id="setup-canvas-feed"
                    type="url"
                    value={canvasCalendarRssDraft}
                    onChange={(e) => setCanvasCalendarRssDraft(e.target.value)}
                    placeholder="https://canvas.example.edu/feeds/calendars/user_xxx.ics"
                    style={{
                        width: '100%',
                        padding: '10px 12px',
                        borderRadius: 6,
                        border: '1px solid var(--h18-border)',
                        background: 'var(--h18-surface2)',
                        color: 'var(--h18-text)',
                        fontSize: 12,
                        fontFamily: 'monospace',
                        outline: 'none',
                        boxSizing: 'border-box',
                    }}
                />
                <p
                    style={{
                        marginTop: 8,
                        fontSize: 11,
                        color: 'var(--h18-text-mid)',
                        lineHeight: 1.55,
                    }}
                >
                    登入 Canvas，在 Calendar 頁面點選「Calendar Feed」並複製連結。
                    持有連結的人可以讀取你的課程行事曆，請勿分享。
                </p>
                {canvasIntegrationError && (
                    <div
                        style={{
                            marginTop: 10,
                            padding: '8px 12px',
                            background: 'rgba(220, 38, 38, 0.15)',
                            border: '1px solid rgba(220, 38, 38, 0.4)',
                            borderRadius: 6,
                            color: 'var(--h18-hot)',
                            fontSize: 12,
                        }}
                    >
                        ⚠ {canvasIntegrationError}
                    </div>
                )}
            </div>

            <div className="setup-actions" style={{ marginTop: 24 }}>
                {/* 沒填連結時「略過」和「繼續」是同一件事，只留一顆；填了才有
                    「不存，略過」和「儲存並繼續」兩種選擇。 */}
                {canvasCalendarRssDraft.trim() ? (
                    <>
                        <button
                            className="setup-button secondary"
                            onClick={() => saveCanvasCalendarRssAndContinue(true)}
                            disabled={canvasIntegrationBusy}
                        >
                            略過
                        </button>
                        <button
                            className="setup-button primary"
                            onClick={() => saveCanvasCalendarRssAndContinue(false)}
                            disabled={canvasIntegrationBusy}
                        >
                            {canvasIntegrationBusy ? '儲存中…' : '儲存並繼續'}
                            {!canvasIntegrationBusy && <ArrowRight className="w-5 h-5" />}
                        </button>
                    </>
                ) : (
                    <button
                        className="setup-button primary"
                        onClick={() => saveCanvasCalendarRssAndContinue(true)}
                        disabled={canvasIntegrationBusy}
                    >
                        略過，之後再設定
                        {!canvasIntegrationBusy && <ArrowRight className="w-5 h-5" />}
                    </button>
                )}
            </div>

        </div>
    );

    // Render checking step
    const renderChecking = () => (
        <div className="setup-step checking-step">
            <Loader2 className="w-16 h-16 text-blue-500 animate-spin" />
            <h2 className="setup-subtitle">正在檢查系統環境...</h2>
            <p className="setup-description">請稍候，正在檢測必要的依賴項目</p>
        </div>
    );

    const renderGpuCheck = () => (
        <div className="setup-step review-step">
            <h2 className="setup-subtitle">本機轉錄與硬體資訊</h2>
            <p className="setup-description">
                即時英語轉錄使用 CPU 執行，這台電腦可以直接錄音，不需要顯示卡，也不用安裝驅動程式。
            </p>
            {hardwareInfo.length > 0 && (
                <p className="setup-hardware-note">
                    另外偵測到下列圖形加速。它只會用來加快本機翻譯，和錄音轉錄無關：
                </p>
            )}
            {hardwareInfo.length > 0 && (
                <div className="requirements-list">
                    {hardwareInfo.map(({ label, detail }) => (
                        <div className="requirement-item installed" key={label}>
                            <div className="requirement-info">
                                <CheckCircle className="w-5 h-5 text-green-500" />
                                <div className="requirement-details">
                                    <span className="requirement-name">{label}</span>
                                    <span className="requirement-desc">{detail}</span>
                                </div>
                            </div>
                        </div>
                    ))}
                </div>
            )}
            <div className="setup-actions">
                <button className="setup-button primary" onClick={continueFromGpuCheck}>
                    繼續 <ArrowRight className="w-5 h-5" />
                </button>
            </div>
        </div>
    );

    // Render review step
    const renderReview = () => {
        if (!status) return (
            <div className="setup-step review-step">
                <div className="setup-error">{error}</div>
                <button className="setup-button secondary" onClick={checkRequirements}>
                    重新檢查
                </button>
            </div>
        );

        const missingRequired = setupService.getMissingRequirements(status);
        const missingOptional = setupService.getOptionalMissing(status);
        const allInstalled = missingRequired.length === 0;
        const systemBlocked = missingRequired.some(r => r.category === 'System');
        const downloadSize = status.total_download_size_mb +
            missingOptional
                .filter((req) => selectedOptional.includes(req.id))
                .reduce((sum, req) => sum + req.install_size_mb, 0);

        return (
            <div className="setup-step review-step">
                <h2 className="setup-subtitle">環境檢查結果</h2>

                {error && (
                    <div className="setup-error">
                        <XCircle className="w-5 h-5" />
                        {error}
                    </div>
                )}

                <div className="requirements-list">
                    {status.requirements.map(req => (
                        <div
                            key={req.id}
                            className={`requirement-item ${isInstalled(req.status) ? 'installed' : 'missing'}`}
                        >
                            <div className="requirement-info">
                                {getCategoryIcon(req.category)}
                                <div className="requirement-details">
                                    <span className="requirement-name">
                                        {req.name}
                                        {req.is_optional && <span className="optional-badge">可選</span>}
                                    </span>
                                    <span className="requirement-desc">{req.description}</span>
                                </div>
                            </div>
                            <div className="requirement-status">
                                {getStatusIcon(req)}
                                {!isInstalled(req.status) && req.install_size_mb > 0 && (
                                    <span className="requirement-size">~{formatDownloadSize(req.install_size_mb)}</span>
                                )}
                            </div>
                        </div>
                    ))}
                </div>

                {missingRequired.length > 0 && (
                    <div className="install-summary">
                        <p>
                            需要安裝 <strong>{missingRequired.length}</strong> 個必要項目
                            {missingOptional.length > 0 && `，${missingOptional.length} 個可選項目`}
                        </p>
                        <p className="install-estimate">
                            {systemBlocked
                                ? '請先確認作業系統及可用磁碟空間，再重新檢查。'
                                : `預計下載約 ${formatDownloadSize(downloadSize)}`}
                        </p>

                        {missingOptional.map((req) => (
                            <label className="optional-checkbox" key={req.id}>
                                <input
                                    type="checkbox"
                                    checked={selectedOptional.includes(req.id)}
                                    onChange={(e) =>
                                        setSelectedOptional((prev) =>
                                            e.target.checked
                                                ? [...prev, req.id]
                                                : prev.filter((id) => id !== req.id),
                                        )
                                    }
                                />
                                同時安裝 {req.name}（{formatDownloadSize(req.install_size_mb)}）
                            </label>
                        ))}
                    </div>
                )}

                <div className="setup-actions">
                    <button
                        className="setup-button secondary"
                        onClick={checkRequirements}
                    >
                        <RefreshCw className="w-4 h-4" /> 重新檢查
                    </button>

                    {allInstalled ? (
                        <button
                            className="setup-button primary"
                            onClick={finishSetup}
                        >
                            繼續 <ArrowRight className="w-5 h-5" />
                        </button>
                    ) : (
                        <button
                            className="setup-button primary"
                            onClick={startInstallation}
                            disabled={systemBlocked || isInstalling}
                        >
                            <Download className="w-5 h-5" /> 開始安裝
                        </button>
                    )}
                </div>
            </div>
        );
    };

    // Render installing step
    const renderInstalling = () => {
        const tasks = Object.values(progressMap);
        const completedCount = tasks.filter(t => t.status === 'Completed').length;
        const currentTask = tasks.find(t => t.status === 'InProgress');
        const overallProgress = tasks.length > 0
            ? Math.round((completedCount / tasks.length) * 100)
            : 0;

        return (
            <div className="setup-step installing-step">
                <h2 className="setup-subtitle">正在安裝...</h2>

                {error && (
                    <div className="setup-error">
                        <XCircle className="w-5 h-5" />
                        {error}
                    </div>
                )}

                <div className="overall-progress">
                    <div className="progress-bar">
                        <div
                            className="progress-fill"
                            style={{ width: `${overallProgress}%` }}
                        />
                    </div>
                    <span className="progress-text">{overallProgress}%</span>
                </div>

                {currentTask && (
                    <div className="current-task">
                        <Loader2 className="w-5 h-5 animate-spin" />
                        <span>{currentTask.task_name}</span>
                        {currentTask.message && (
                            <span className="task-message">{currentTask.message}</span>
                        )}
                    </div>
                )}

                <div className="task-list">
                    {tasks.map(task => (
                        <div
                            key={task.task_id}
                            className={`task-item ${task.status === 'Completed' ? 'completed' :
                                task.status === 'InProgress' ? 'active' :
                                    typeof task.status === 'object' ? 'failed' : 'pending'
                                }`}
                        >
                            <span className="task-name">{task.task_name}</span>
                            {task.status === 'Completed' && <CheckCircle className="w-4 h-4 text-green-500" />}
                            {task.status === 'InProgress' && (
                                <span className="task-progress">{getProgressPercentage(task)}%</span>
                            )}
                            {typeof task.status === 'object' && task.status.Failed && (
                                <XCircle className="w-4 h-4 text-red-500" />
                            )}
                        </div>
                    ))}
                </div>

                <button
                    className="setup-button secondary"
                    onClick={cancelInstallation}
                    disabled={!isInstalling}
                >
                    取消安裝
                </button>
            </div>
        );
    };

    // Render complete step
    const renderComplete = () => (
        <div className="setup-step complete-step">
            <div className="complete-icon">
                <CheckCircle className="w-20 h-20 text-green-500" />
            </div>

            <h2 className="setup-subtitle">設置完成！</h2>
            <p className="setup-description">
                翻譯可在「個人頁 → 翻譯」另行設定。摘要與問答可在「個人頁 → AI 服務」選擇本機或雲端服務。
            </p>

            <div className="feature-summary">
                <div className="feature-item">
                    <CheckCircle className="w-5 h-5 text-green-500" />
                    <span>已安裝 Nemotron 英語轉錄模型</span>
                </div>
            </div>

            <button className="setup-button primary" onClick={onComplete}>
                開始使用 <ArrowRight className="w-5 h-5" />
            </button>
        </div>
    );

    return (
        <div className="setup-wizard">
            <div className="setup-container">
                {/* Progress indicator — driven by SETUP_VISUAL_STEPS
                    (cp75.23). The two ai-* steps share a single dot since
                    the user experience is "one thing" (configure an LLM)
                    split across two screens for viewport reasons. */}
                {(() => {
                    const normalisedStep: WizardStep = step === 'ai-config' ? 'ai-provider' : step;
                    const currentIdx = SETUP_VISUAL_STEPS.indexOf(normalisedStep);
                    return (
                        <div className="step-indicator">
                            {SETUP_VISUAL_STEPS.map((s, i) => (
                                <div
                                    key={s}
                                    className={`step-dot ${s === normalisedStep ? 'active' : currentIdx > i ? 'done' : ''}`}
                                />
                            ))}
                        </div>
                    );
                })()}

                {/* Step content */}
                {step === 'welcome' && renderWelcome()}
                {step === 'language' && renderLanguage()}
                {step === 'ai-provider' && renderAIProvider()}
                {step === 'ai-config' && renderAIConfig()}
                {step === 'recording-consent' && renderRecordingConsent()}
                {step === 'canvas-integration' && renderCanvasIntegration()}
                {step === 'checking' && renderChecking()}
                {step === 'gpu-check' && renderGpuCheck()}
                {step === 'review' && renderReview()}
                {step === 'installing' && renderInstalling()}
                {step === 'complete' && renderComplete()}
            </div>
        </div>
    );
}
