/**
 * H18 ProfilePanes · v0.7.0 Phase 6.7
 *
 * 8 個 sub-pane 元件 + 共用 primitives (PHeader / PHead / PRow /
 * PSelect / PToggle / PBtn / PInput / PSeg)。
 *
 * 對應 docs/design/h18-deep/h18-nav-pages.jsx L1247-3170。
 *
 * 規則：UI 1:1 prototype 視覺；wiring 大部分留白（顯示成 controlled
 * local state stubs，不寫到 storageService）。等下個 wiring audit
 * CP 統一接。例外：
 *  - PAppearance theme toggle → real (toggleTheme + applyTheme)
 *  - POverview logout → real (authService.logout via context)
 *  - PData 回收桶列表 → 顯示真資料 (storageService.listTrashed*)
 */

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { authService } from '../../services/authService';
import { audioDeviceService } from '../../services/audioDeviceService';
import { microphonePermissionHelp } from '../../services/mediaPermissionService';
import { storageService } from '../../services/storageService';
import {
    DEFAULT_GEMMA_ENDPOINT,
    gemmaLaunchArgs,
    installedGemmaModel,
    managedGemmaPort,
    type GemmaSidecarStatus,
    type GemmaVariant,
} from '../../services/gemmaSidecar';
import { confirmService } from '../../services/confirmService';
import { toastService } from '../../services/toastService';
import type { Course, Lecture } from '../../types';
import { useAppSettings } from './useAppSettings';
import LayoutPreviewSVG, { type Variant } from './LayoutPreviewSVG';
import {
    OpenAIIcon,
    GitHubIcon,
    GenericProviderIcon,
} from './providerIcons';
import { usageTracker } from '../../services/llm/usageTracker';
import LocalOpenAIForm from '../LocalOpenAIForm';
import { getDefaultProvider, setDefaultProvider } from '../../services/llm/defaultProvider';
import { LOCAL_PROVIDER_ID, readLocalConnection } from '../../services/llm/providers/local-openai';
import { keyStore } from '../../services/llm/keyStore';
import { ChatGPTOAuthProvider } from '../../services/llm/providers/chatgpt-oauth';
import { fetchCalendarFeed } from '../../services/canvasFeedService';
import { saveCanvasCache } from '../../services/canvasCacheService';
import CanvasPairingWizard, { type PairingChanges } from './CanvasPairingWizard';
import { keymapService } from '../../services/keymapService';
import {
    DEFAULT_KEYMAP,
    type ActionId,
} from '../../services/__contracts__/keymapService.contract';
import { comboFromEvent } from '../../utils/kbd';
import { getPlatform } from '../../utils/platform';
import { formatBytes } from '../../types/setup';
import type { UpdateInfo } from '../../services/updateService';
import { autoInstallEnabled, rememberUpdatePreference, updateDownloadUrl, useUpdatePrompt } from './UpdatePrompt';
import { REPOSITORY_URL } from '../../utils/projectLinks';
import s from './ProfilePage.module.css';

/* ────────── provider credential helpers ───────── */

const PROVIDER_FIELDS: Record<string, string> = {
    'github-models': 'pat',
    openai: 'apiKey',
    anthropic: 'apiKey',
    gemini: 'apiKey',
    azure: 'apiKey',
    'chatgpt-oauth': 'accessToken',
};

const PROVIDER_STATUS_EVT = 'classnote-provider-status-changed';

function dispatchProviderStatusChange() {
    window.dispatchEvent(new CustomEvent(PROVIDER_STATUS_EVT));
}

function isProviderConfigured(providerId: string): boolean {
    if (providerId === 'openai') {
        return keyStore.has('chatgpt-oauth', 'accessToken');
    }
    if (providerId === LOCAL_PROVIDER_ID) return !!readLocalConnection();
    const field = PROVIDER_FIELDS[providerId];
    return field ? keyStore.has(providerId, field) : false;
}

function getProviderModeLabel(providerId: string): string {
    if (providerId === 'openai') {
        if (keyStore.has('chatgpt-oauth', 'accessToken')) return '已設定 · 訂閱';
        if (keyStore.has('openai', 'apiKey')) return '已存 API key · 尚未支援';
    }
    return isProviderConfigured(providerId) ? '已設定' : '未設定';
}

function useProviderStatus(providerId: string) {
    const [status, setStatus] = useState(() => getProviderModeLabel(providerId));
    useEffect(() => {
        const refresh = () => setStatus(getProviderModeLabel(providerId));
        refresh();
        window.addEventListener(PROVIDER_STATUS_EVT, refresh);
        return () => window.removeEventListener(PROVIDER_STATUS_EVT, refresh);
    }, [providerId]);
    return status;
}

/* ────────── primitives ───────── */

export function PHeader({ title, hint }: { title: string; hint?: ReactNode }) {
    return (
        <div className={s.pageHeader}>
            <h1 className={s.pageTitle}>{title}</h1>
            {hint && <p className={s.pageHint}>{hint}</p>}
        </div>
    );
}

export function PHead({ children, first }: { children: ReactNode; first?: boolean }) {
    return <div className={`${s.pHead} ${first ? s.pHeadFirst : ''}`}>{children}</div>;
}

export function PRow({
    label,
    hint,
    right,
    children,
}: {
    label: string;
    hint?: ReactNode;
    right?: ReactNode;
    children?: ReactNode;
}) {
    return (
        <div className={s.row}>
            <div className={s.rowMain}>
                <div className={s.rowLabel}>{label}</div>
                {hint && <div className={s.rowHint}>{hint}</div>}
                {children}
            </div>
            {right && <div className={s.rowRight}>{right}</div>}
        </div>
    );
}

export function PSelect({
    value,
    options,
    onChange,
}: {
    value: string;
    options: string[];
    onChange?: (v: string) => void;
}) {
    return (
        <select
            value={value}
            onChange={(e) => onChange?.(e.target.value)}
            className={s.select}
        >
            {options.map((o) => (
                <option key={o} value={o}>
                    {o}
                </option>
            ))}
        </select>
    );
}

export function PToggle({
    on,
    onChange,
    label = '切換',
    disabled = false,
}: {
    disabled?: boolean;
    on: boolean;
    label?: string;
    onChange?: (v: boolean) => void;
}) {
    return (
        <button
            type="button"
            disabled={disabled}
            onClick={() => onChange?.(!on)}
            className={`${s.toggle} ${on ? s.toggleOn : ''}`}
            aria-pressed={on}
            aria-label={label}
        >
            <span className={s.toggleKnob} />
        </button>
    );
}

export function PBtn({
    children,
    primary,
    danger,
    onClick,
    disabled,
}: {
    children: ReactNode;
    primary?: boolean;
    danger?: boolean;
    onClick?: () => void;
    disabled?: boolean;
}) {
    return (
        <button
            type="button"
            onClick={onClick}
            disabled={disabled}
            className={`${s.btn} ${primary ? s.btnPrimary : ''} ${danger ? s.btnDanger : ''}`}
        >
            {children}
        </button>
    );
}

export function PInput({
    value,
    onChange,
    placeholder,
    secret,
    monospace,
    wide,
}: {
    value: string;
    onChange?: (v: string) => void;
    placeholder?: string;
    secret?: boolean;
    monospace?: boolean;
    wide?: boolean;
}) {
    return (
        <input
            type={secret ? 'password' : 'text'}
            autoComplete={secret ? 'off' : undefined}
            value={value}
            onChange={(e) => onChange?.(e.target.value)}
            placeholder={placeholder}
            className={`${s.input} ${monospace ? s.inputMono : ''} ${wide ? s.inputWide : ''}`}
        />
    );
}

export function PSeg<T extends string>({
    value,
    options,
    onChange,
}: {
    value: T;
    options: { value: T; label: string }[];
    onChange?: (v: T) => void;
}) {
    return (
        <div className={s.seg}>
            {options.map((o) => (
                <button
                    key={o.value}
                    type="button"
                    onClick={() => onChange?.(o.value)}
                    className={`${s.segBtn} ${o.value === value ? s.segBtnActive : ''}`}
                >
                    {o.label}
                </button>
            ))}
        </div>
    );
}

/* ════════════════════════════════════════════════════════════════
 * POverview — 學習總覽 + 登出
 * ════════════════════════════════════════════════════════════════ */

export function POverview({
    username,
    initial,
    onLogout,
}: {
    username: string;
    initial: string;
    onLogout: () => void;
}) {
    const [stats, setStats] = useState<{
        courses: number;
        lectures: number;
        totalMin: number;
    }>({ courses: 0, lectures: 0, totalMin: 0 });

    useEffect(() => {
        let cancelled = false;
        Promise.all([
            storageService.listCourses().catch(() => [] as Course[]),
            storageService.listLectures().catch(() => []),
        ]).then(([courses, lectures]) => {
            if (cancelled) return;
            const totalMin = Math.floor(
                lectures.reduce((acc, l) => acc + (l.duration || 0), 0) / 60,
            );
            setStats({
                courses: courses.length,
                lectures: lectures.length,
                totalMin,
            });
        });
        return () => {
            cancelled = true;
        };
    }, []);

    return (
        <div>
            <PHeader title="總覽" hint="這個帳號的學習軌跡。" />

            <div className={s.heroCard}>
                <div className={s.heroAvatar}>{initial}</div>
                <div className={s.heroBody}>
                    <h2 className={s.heroName}>{username}</h2>
                    <p className={s.heroSub}>本機帳號 · 課堂資料儲存在這部電腦</p>
                </div>
                <button
                    type="button"
                    onClick={onLogout}
                    className={s.logoutBtn}
                    title="登出"
                    aria-label="登出"
                >
                    <svg width="14" height="14" viewBox="0 0 20 20" fill="none">
                        <path
                            d="M9 4 L4 4 L4 16 L9 16"
                            stroke="currentColor"
                            strokeWidth="1.5"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                        />
                        <path
                            d="M13 7 L16 10 L13 13"
                            stroke="currentColor"
                            strokeWidth="1.5"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                        />
                        <line
                            x1="16"
                            y1="10"
                            x2="8"
                            y2="10"
                            stroke="currentColor"
                            strokeWidth="1.5"
                            strokeLinecap="round"
                        />
                    </svg>
                </button>
            </div>

            <div className={s.bigHero}>
                <div className={s.bigHeroEyebrow}>你已經累積了</div>
                <div className={s.bigHeroNumber}>
                    {(stats.totalMin / 60).toFixed(1)}
                </div>
                <div className={s.bigHeroUnit}>
                    <span>
                        小時的學習{' '}
                        <span className={s.bigHeroUnitVal}>{stats.lectures}</span> 堂課
                    </span>
                    <span>
                        <span className={s.bigHeroUnitVal}>{stats.courses}</span> 門課程
                    </span>
                </div>
            </div>

            <PHead>連結</PHead>
            <PRow
                label="GitHub"
                hint="原始碼、問題回報與版本說明"
                right={
                    <PBtn
                        onClick={async () => {
                            const { openUrl } = await import(
                                '@tauri-apps/plugin-opener'
                            );
                            await openUrl(REPOSITORY_URL);
                        }}
                    >
                        前往
                    </PBtn>
                }
            />
        </div>
    );
}


/* ════════════════════════════════════════════════════════════════
 * PTranscribe — 本地轉錄
 * ════════════════════════════════════════════════════════════════ */

type TranscriptionVariant = 'int8' | 'fp32';

interface TranscriptionStatus {
    variants: Array<{
        variant: TranscriptionVariant;
        present: boolean;
        bytes_on_disk: number;
        total_size: number;
    }>;
    loaded_variant: TranscriptionVariant | null;
}

export function PTranscribe() {
    const { settings, loading, update } = useAppSettings();
    const [status, setStatus] = useState<TranscriptionStatus | null>(null);
    const [statusError, setStatusError] = useState(false);
    const [downloading, setDownloading] = useState<TranscriptionVariant | null>(null);
    const [progress, setProgress] = useState<{ downloaded: number; total: number }>();

    const refresh = useCallback(async () => {
        setStatusError(false);
        try {
            const result = await invoke<TranscriptionStatus>('get_parakeet_status');
            if (!result?.variants?.length) throw new Error('缺少模型資訊');
            setStatus(result);
            return result;
        } catch (err) {
            console.warn('[PTranscribe] get_parakeet_status failed:', err);
            setStatus(null);
            setStatusError(true);
            return null;
        }
    }, []);

    useEffect(() => { void refresh(); }, [refresh]);

    // Match asr_start_session: use a present preferred model, otherwise
    // retain an already loaded model or pick the first available variant.
    const installed = status?.variants.filter(v => v.present) ?? [];
    const preferred = settings?.experimental?.parakeetVariant;
    const selected = installed.find(v => v.variant === preferred)
        ?? installed.find(v => v.variant === status?.loaded_variant)
        ?? installed[0];

    const download = async (target: TranscriptionVariant) => {
        if (downloading) return;
        setDownloading(target);
        let unlisten: (() => void) | undefined;
        try {
            const { listen } = await import('@tauri-apps/api/event');
            // Rust reports progress per file. Keep each file's last count
            // so the displayed total never resets at file boundaries.
            const bytes = new Map<number, number>();
            unlisten = await listen<{
                variant: TranscriptionVariant;
                file_index: number;
                file_downloaded: number;
                total_size: number;
            }>('parakeet-download-progress', ({ payload }) => {
                if (payload.variant !== target) return;
                bytes.set(payload.file_index, payload.file_downloaded);
                setProgress({
                    downloaded: [...bytes.values()].reduce((sum, n) => sum + n, 0),
                    total: payload.total_size,
                });
            });
            await invoke('parakeet_download_model', { variant: target });
            const result = await refresh();
            if (!result?.variants.some(v => v.variant === target && v.present)) {
                throw new Error('無法確認模型檔案完整，請重新檢查。');
            }
            toastService.success('模型下載完成', `Nemotron ${target.toUpperCase()} 已可使用。`);
        } catch (err) {
            toastService.error('模型下載失敗', err instanceof Error ? err.message : String(err));
        } finally {
            unlisten?.();
            setDownloading(null);
            setProgress(undefined);
        }
    };

    return (
        <div>
            <PHeader
                title="本地轉錄模型"
                hint="Nemotron 使用本機 CPU 即時轉錄英語。錄音時不需要網路，翻譯與摘要可另外設定。"
            />
            <PHead first>模型</PHead>
            {!status ? (
                <PRow
                    label={statusError ? '無法讀取模型狀態' : '正在檢查本機模型…'}
                    right={statusError && <PBtn onClick={() => void refresh()}>重新檢查</PBtn>}
                />
            ) : (
                <PRow
                    label="模型管理"
                    hint={installed.length
                        ? '切換模型會在下次開始錄音時生效，進行中的錄音不受影響。'
                        : '請先下載一個模型，建議選擇檔案較小的 INT8。'}
                >
                    <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 4 }}>
                        {status.variants.map(v => (
                            <ModelCard
                                key={v.variant}
                                name={`Nemotron ${v.variant.toUpperCase()}`}
                                size={formatBytes(v.total_size)}
                                badge={v.present ? (status.loaded_variant === v.variant ? '已載入' : '已安裝') : '未安裝'}
                                hint={v.variant === 'int8' ? '量化版，所需空間較少' : '完整精度版，所需空間較多'}
                                loaded={v.present}
                                active={selected?.variant === v.variant}
                                activeLabel="已選擇"
                                downloading={downloading === v.variant}
                                progress={downloading === v.variant ? progress : undefined}
                                actionLabel={v.bytes_on_disk > 0 ? '繼續下載' : '下載'}
                                onSelect={loading ? undefined : () => void update({
                                    experimental: { ...settings?.experimental, parakeetVariant: v.variant },
                                })}
                                onDownload={downloading ? undefined : () => void download(v.variant)}
                            />
                        ))}
                    </div>
                </PRow>
            )}
        </div>
    );
}

function ModelCard({
    name,
    size,
    badge,
    hint,
    loaded,
    actionLabel,
    active,
    activeLabel = '使用中',
    downloading,
    progress,
    onSelect,
    onDownload,
}: {
    name: string;
    size: string;
    badge: string;
    hint: string;
    loaded?: boolean;
    actionLabel?: string;
    /** True when this is the user's currently selected variant. */
    active?: boolean;
    activeLabel?: string;
    /** Currently downloading this card's variant. */
    downloading?: boolean;
    /** Live progress for this variant during download. */
    progress?: { downloaded: number; total: number };
    /** Click handler for switching to this variant. */
    onSelect?: () => void;
    /** Click handler for the「下載」action button. */
    onDownload?: () => void;
}) {
    // cp75.10 — card behaviour:
    //   - loaded + !active → click row OR button to switch
    //   - !loaded         → click button to download (row click is no-op)
    //   - downloading     → button shows progress / disabled
    //   - active          → 使用中 (no action)
    const cardInteractive = !!loaded && !!onSelect && !active;
    const showDownload = !loaded;
    const handleRowClick = () => {
        if (!cardInteractive) return;
        onSelect?.();
    };
    const handleBtnClick: React.MouseEventHandler<HTMLButtonElement> = (e) => {
        // Don't bubble — otherwise loaded cards' row click ALSO fires.
        e.stopPropagation();
        if (active) return;
        if (showDownload) {
            if (downloading) return;
            onDownload?.();
        } else if (loaded) {
            onSelect?.();
        }
    };
    const pctNum =
        progress && progress.total > 0
            ? Math.min(100, Math.round((progress.downloaded / progress.total) * 100))
            : null;
    const btnLabel = active
        ? activeLabel
        : downloading
        ? pctNum !== null
            ? `下載中 ${pctNum}%`
            : '下載中…'
        : loaded
        ? '切換'
        : actionLabel || '下載';
    return (
        <div
            role={cardInteractive ? 'button' : undefined}
            tabIndex={cardInteractive ? 0 : undefined}
            onClick={handleRowClick}
            onKeyDown={(e) => {
                if (!cardInteractive) return;
                if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    handleRowClick();
                }
            }}
            style={{
                padding: '10px 12px',
                borderRadius: 6,
                border: `1px solid ${active ? 'var(--h18-accent)' : 'var(--h18-border-soft)'}`,
                background: active ? 'var(--h18-chip-bg)' : 'var(--h18-surface2)',
                display: 'grid',
                gridTemplateColumns: '140px 80px 80px 1fr auto',
                gap: 10,
                alignItems: 'center',
                cursor: cardInteractive ? 'pointer' : 'default',
                opacity: !loaded && !downloading ? 0.85 : 1,
            }}
        >
            <div style={{ fontSize: 12, fontWeight: 600, fontFamily: 'var(--h18-font-mono)' }}>
                {name}
            </div>
            <div style={{ fontSize: 10, color: 'var(--h18-text-dim)', fontFamily: 'var(--h18-font-mono)' }}>
                {size}
            </div>
            <div style={{ fontSize: 10, color: 'var(--h18-text-dim)', fontFamily: 'var(--h18-font-mono)' }}>
                {badge}
            </div>
            <div style={{ fontSize: 10, color: 'var(--h18-text-mid)', lineHeight: 1.4 }}>
                {hint}
            </div>
            <button
                type="button"
                onClick={handleBtnClick}
                disabled={active || (showDownload ? downloading || !onDownload : !onSelect)}
                style={{
                    padding: '4px 10px',
                    fontSize: 11,
                    borderRadius: 4,
                    border: '1px solid var(--h18-border-soft)',
                    background: active
                        ? 'var(--h18-surface)'
                        : 'var(--h18-surface)',
                    color: active
                        ? 'var(--h18-text-dim)'
                        : showDownload
                        ? 'var(--h18-accent)'
                        : 'var(--h18-text)',
                    cursor: active
                        ? 'default'
                        : downloading
                        ? 'wait'
                        : 'pointer',
                    fontFamily: 'var(--h18-font-mono)',
                }}
            >
                {btnLabel}
            </button>
        </div>
    );
}

/* ════════════════════════════════════════════════════════════════
 * PTranslate — 翻譯
 * ════════════════════════════════════════════════════════════════ */

type Engine = 'gemma' | 'google' | 'local';

const SRC_LANG_OPTIONS: { label: string; value: string }[] = [
    { label: '預設（英文）', value: 'auto' },
    { label: '英文', value: 'en' },
    { label: '中文（繁）', value: 'zh-TW' },
    { label: '中文（簡）', value: 'zh-CN' },
    { label: '日文', value: 'ja' },
    { label: '韓文', value: 'ko' },
];

const TGT_LANG_OPTIONS: { label: string; value: string }[] = [
    { label: '中文（繁）', value: 'zh-TW' },
    { label: '中文（簡）', value: 'zh-CN' },
    { label: '英文', value: 'en' },
    { label: '日文', value: 'ja' },
    { label: '韓文', value: 'ko' },
];

function labelOf(opts: { label: string; value: string }[], value?: string): string {
    return opts.find((o) => o.value === value)?.label || opts[0].label;
}
function valueOf(opts: { label: string; value: string }[], label: string): string {
    return opts.find((o) => o.label === label)?.value || opts[0].value;
}

type SidecarBringUp = 'already_running' | 'spawned' | 'timeout' | 'binary_not_found' | 'spawn_error' | 'port_in_use';

const SIDECAR_BRING_UP_LABEL: Record<SidecarBringUp, string> = {
    already_running: '翻譯服務已在執行',
    spawned: '翻譯服務已啟動',
    timeout: '翻譯服務在 30 秒內未回應，請檢查可用記憶體。',
    binary_not_found: '找不到本機翻譯程式 llama-server。',
    spawn_error: '無法啟動翻譯服務，請先停止舊服務後重試。',
    port_in_use: '連接埠已被其他程式使用，請在下方更換連接埠後再啟動。',
};

function SubtitleDisplayMode({ sub, update }: {
    sub: import('../../types').AppSettings['subtitle'] | undefined;
    update: ReturnType<typeof useAppSettings>['update'];
}) {
    return (
        <PRow
            label="錄音字幕顯示"
            hint="沒有譯文時會顯示原文。只看原文仍會執行已開啟的自動翻譯。"
            right={
                <PSeg
                    value={sub?.display_mode ?? 'both'}
                    options={[
                        { value: 'both', label: '雙語' },
                        { value: 'en', label: '原文' },
                        { value: 'zh', label: '譯文' },
                    ]}
                    onChange={(display_mode) => update({
                        subtitle: {
                            ...(sub ?? {
                                font_size: 18, font_color: '#fff', background_opacity: 0.8, position: 'bottom',
                            }),
                            display_mode,
                        },
                    })}
                />
            }
        />
    );
}

export function PTranslate() {
    const { settings, update } = useAppSettings();
    const t = settings?.translation;
    const sub = settings?.subtitle;

    const engine: Engine = (t?.provider as Engine) || 'gemma';
    const srcLabel = labelOf(SRC_LANG_OPTIONS, t?.source_language);
    const tgtLabel = labelOf(TGT_LANG_OPTIONS, t?.target_language);

    // Gemma sidecar lifecycle (移植自 legacy SettingsTranslation —
    // 沒這個 UI 使用者就沒地方手動啟動 / 重啟 llama-server。
    // App.tsx 有 boot-time autostart 但不 cover「下載完成後立刻想用」
    // 或「sidecar crashed 想重啟」的場景)。
    const [gemmaStatus, setGemmaStatus] = useState<GemmaSidecarStatus | null>(
        null,
    );
    const [sidecarBusy, setSidecarBusy] = useState<'idle' | 'starting' | 'stopping'>(
        'idle',
    );
    const [sidecarMsg, setSidecarMsg] = useState<string | null>(null);
    const [ct2Available, setCt2Available] = useState(false);
    const selected = gemmaStatus && installedGemmaModel(gemmaStatus, t?.gemma_variant);
    const canManage = !!gemmaStatus?.binary_path && managedGemmaPort(t?.gemma_endpoint) !== null;
    // Older native builds advertised two mirrors that require credentials.
    // Keep existing local files selectable, never offer those broken links.
    const variants = gemmaStatus?.variants?.filter(v => v.present || v.variant === '4b');

    useEffect(() => {
        void invoke<{ nmt_local: boolean }>('get_build_features')
            .then(features => setCt2Available(!!features?.nmt_local))
            .catch(() => setCt2Available(false));
    }, []);

    // S3g — Gemma model download flow. Moved from legacy SettingsTranslation
    // so that PTranslate is the single source of truth for the model. The
    // long-running download integrates with taskTrackerService so the global
    // TopBar TaskIndicator (S2.5) renders the same progress without a second
    // bar inside this pane.
    const [downloading, setDownloading] = useState(false);
    // Tracker id is kept in a ref so the listen() callback can read the
    // current id without re-creating the closure each render.
    const downloadTaskIdRef = useRef<string | null>(null);

    const refreshGemmaStatus = async () => {
        try {
            const { invoke } = await import('@tauri-apps/api/core');
            const s = await invoke<GemmaSidecarStatus>('get_gemma_status');
            setGemmaStatus(s);
        } catch (err) {
            console.warn('[PTranslate] get_gemma_status failed:', err);
        }
    };

    useEffect(() => {
        void refreshGemmaStatus();
        // Poll every 5s while this pane is mounted so the indicator
        // reflects real state (sidecar can crash / be killed externally).
        const id = setInterval(refreshGemmaStatus, 5_000);
        return () => clearInterval(id);
    }, []);

    /**
     * Handle the 下載 button click.
     *
     * Flow:
     *   1. Open a tracker entry (kind: 'export' — closest to "long file
     *      operation"; the contract has no 'download' kind and 'summarize'
     *      / 'index' would surface a misleading W18 success toast).
     *   2. Subscribe to `gemma-download-progress` (rust emits 0-100 percent;
     *      we normalise to 0-1 for the tracker).
     *   3. await `download_gemma_model`. On success: complete + refresh
     *      status + success toast. On failure: fail + error toast.
     *   4. Always unlisten the progress channel and clear the busy flag
     *      in `finally` so a transient error doesn't strand the button
     *      in 「下載中…」.
     *
     * Concurrent clicks are no-ops — guarded by the `downloading` state.
     */
    const handleDownload = async () => {
        if (downloading) return;
        const variant = '4b';
        setDownloading(true);

        const { taskTrackerService } = await import(
            '../../services/taskTrackerService'
        );
        const { toastService } = await import('../../services/toastService');
        const { invoke } = await import('@tauri-apps/api/core');
        const { listen } = await import('@tauri-apps/api/event');

        const variantLabel = variant.toUpperCase();
        const taskId = taskTrackerService.start({
            kind: 'export',
            label: `下載 Gemma ${variantLabel} 模型`,
        });
        downloadTaskIdRef.current = taskId;

        let unlisten: (() => void) | null = null;
        try {
            unlisten = await listen<{
                downloaded: number;
                total: number;
                percent: number;
                speed_mbps: number;
                eta_seconds: number | null;
            }>('gemma-download-progress', (e) => {
                const pct = e.payload.total > 0
                    ? Math.max(0, Math.min(1, e.payload.percent / 100))
                    : 0;
                taskTrackerService.update(taskId, {
                    progress: pct,
                    status: 'running',
                });
            });

            await invoke<string>('download_gemma_model', { variant });

            taskTrackerService.complete(taskId);
            await refreshGemmaStatus();
            toastService.success(
                `Gemma ${variantLabel} 模型下載完成`,
                '選用 TranslateGemma 後，按「啟動」開始本機翻譯。',
            );
        } catch (err) {
            const msg = (err as Error)?.message || String(err);
            taskTrackerService.fail(taskId, msg);
            toastService.error(`Gemma ${variantLabel} 下載失敗`, msg);
        } finally {
            if (unlisten) unlisten();
            downloadTaskIdRef.current = null;
            setDownloading(false);
        }
    };

    const handleStartSidecar = async (variant?: GemmaVariant) => {
        const args = gemmaLaunchArgs(gemmaStatus, { ...t, gemma_variant: variant ?? t?.gemma_variant });
        if (!args || sidecarBusy !== 'idle') return;
        setSidecarMsg(null);
        try {
            if (variant && gemmaStatus?.sidecar_running) {
                setSidecarBusy('stopping');
                await invoke('stop_gemma_sidecar');
            }
            setSidecarBusy('starting');
            const result = await invoke<SidecarBringUp>('start_gemma_sidecar', args);
            setSidecarMsg(SIDECAR_BRING_UP_LABEL[result] || result);
            if (variant && result === 'spawned') {
                await update({ translation: { ...t, gemma_variant: variant } });
            }
        } catch (err) {
            setSidecarMsg((err as Error)?.message || String(err) || '啟動失敗');
        } finally {
            await refreshGemmaStatus();
            setSidecarBusy('idle');
        }
    };

    const handleStopSidecar = async () => {
        setSidecarBusy('stopping');
        setSidecarMsg(null);
        try {
            const { invoke } = await import('@tauri-apps/api/core');
            await invoke('stop_gemma_sidecar');
            setSidecarMsg('翻譯服務已停止');
            await refreshGemmaStatus();
        } catch (err) {
            setSidecarMsg(
                (err as Error)?.message || String(err) || '停止失敗',
            );
        } finally {
            setSidecarBusy('idle');
        }
    };

    return (
        <div>
            <PHeader
                title="翻譯服務"
                hint="預設由本機 TranslateGemma 翻譯。選擇 Google 後，字幕文字會傳送至 Google，即使未填 API 金鑰也會傳送。"
            />

            <PHead first>引擎</PHead>
            <PRow
                label="自動翻譯字幕"
                hint="關閉後停止送出新的翻譯請求，錄音和原文字幕仍會保留。"
                right={
                    <PToggle
                        label="自動翻譯字幕"
                        on={t?.enabled ?? true}
                        onChange={(enabled) => update({ translation: { ...t, enabled } })}
                    />
                }
            />
            <PRow
                label="翻譯後端"
                hint={ct2Available
                    ? '只套用到新字幕，已儲存的字幕不會變更。'
                    : engine === 'local'
                        ? '此版本不支援舊的 CT2 設定，請選擇其他翻譯服務。'
                        : '此版本未包含 CT2。如需本機翻譯，請選擇 TranslateGemma。'}
                right={
                    <PSeg
                        value={engine}
                        onChange={(v) =>
                            update({
                                translation: { ...(t || {}), provider: v as Engine },
                            })
                        }
                        options={[
                            { value: 'gemma', label: 'TranslateGemma' },
                            { value: 'google', label: 'Google Cloud' },
                            ...(ct2Available ? [{ value: 'local' as const, label: '本地 CT2' }] : []),
                        ]}
                    />
                }
            />

            <PHead>TranslateGemma</PHead>
            <PRow
                label="模型管理"
                hint="可下載 4B 模型進行本機翻譯。已安裝的相容 12B 或 27B 模型也可選用。"
            >
                <div
                    style={{
                        marginTop: 10,
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 4,
                    }}
                >
                    {variants?.length ? (
                        variants.map((v) => (
                            <ModelCard
                                key={v.variant}
                                name={`translategemma-${v.label.toLowerCase()}`}
                                size={`${(v.expected_size / 1_000_000_000).toFixed(1)} GB`}
                                badge={v.label}
                                hint={v.variant === '4b' ? '支援 CPU 或 GPU' : '已安裝的本機模型'}
                                loaded={v.present}
                                active={v.present && (selected?.variant === v.variant || !canManage || sidecarBusy !== 'idle')}
                                activeLabel={selected?.variant === v.variant ? '已選擇' : '已安裝'}
                                downloading={downloading && v.variant === '4b'}
                                onSelect={() => handleStartSidecar(v.variant)}
                                onDownload={v.variant === '4b' ? handleDownload : undefined}
                            />
                        ))
                    ) : (
                        <ModelCard
                            name="translategemma-4b"
                            size={`${((gemmaStatus?.model_size_bytes ?? 2489909312) / 1_000_000_000).toFixed(1)} GB`}
                            badge="4B"
                            hint="支援 CPU 或 GPU"
                            loaded={!!gemmaStatus?.model_present}
                            active={!!gemmaStatus?.model_present}
                            activeLabel="已選擇"
                            downloading={downloading}
                            onDownload={handleDownload}
                        />
                    )}
                </div>
            </PRow>
            <PRow
                label="本機翻譯服務"
                hint={sidecarMsg || (
                    gemmaStatus?.sidecar_running ? '執行中。更換連接埠後請先停止，再重新啟動。'
                    : !gemmaStatus ? '正在檢查本機翻譯服務…'
                    : !gemmaStatus.binary_path ? SIDECAR_BRING_UP_LABEL.binary_not_found
                    : !canManage ? '自訂服務請自行啟動。本機啟動需要 HTTP 位址和連接埠。'
                    : !selected ? '請先下載 4B 模型。'
                    : '按「啟動」即可開始使用本機模型。'
                )}
                right={
                    gemmaStatus?.sidecar_running ? (
                        <PBtn
                            danger
                            onClick={handleStopSidecar}
                            disabled={sidecarBusy !== 'idle'}
                        >
                            {sidecarBusy === 'stopping' ? '停止中…' : '停止'}
                        </PBtn>
                    ) : (
                        <PBtn
                            primary
                            onClick={() => handleStartSidecar()}
                            disabled={!canManage || !selected || sidecarBusy !== 'idle'}
                        >
                            {sidecarBusy === 'starting' ? '啟動中…' : '啟動'}
                        </PBtn>
                    )
                }
            />
            <PRow
                label="翻譯服務位址"
                hint={`預設 ${DEFAULT_GEMMA_ENDPOINT}。自訂遠端位址會將字幕文字送往該伺服器。`}
                right={
                    <PInput
                        value={t?.gemma_endpoint ?? ''}
                        placeholder={DEFAULT_GEMMA_ENDPOINT}
                        onChange={(v) => {
                            setSidecarMsg(null);
                            void update({
                                translation: { ...t, gemma_endpoint: v.trim() },
                            });
                        }}
                        monospace
                        wide
                    />
                }
            />

            <PHead>Google 翻譯</PHead>
            <PRow
                label="API key"
                hint="選擇 Google 時，有金鑰會使用 Cloud Translation API，未填則使用非官方網頁介面。"
                right={
                    <PInput
                        placeholder="AIza...."
                        secret
                        value={t?.google_api_key || ''}
                        onChange={(v) =>
                            update({
                                translation: { ...(t || {}), google_api_key: v },
                            })
                        }
                        monospace
                        wide
                    />
                }
            />

            <PHead>語言</PHead>
            <PRow
                label="來源語言"
                hint="僅供翻譯使用，錄音即時轉錄目前支援英語。"
                right={
                    <PSelect
                        value={srcLabel}
                        options={SRC_LANG_OPTIONS.map((o) => o.label)}
                        onChange={(label) =>
                            update({
                                translation: {
                                    ...(t || {}),
                                    source_language: valueOf(
                                        SRC_LANG_OPTIONS,
                                        label,
                                    ) as AppSettingsSourceLang,
                                },
                            })
                        }
                    />
                }
            />
            <PRow
                label="目標語言"
                hint="將新字幕翻譯成這個語言。"
                right={
                    <PSelect
                        value={tgtLabel}
                        options={TGT_LANG_OPTIONS.map((o) => o.label)}
                        onChange={(label) =>
                            update({
                                translation: {
                                    ...(t || {}),
                                    target_language: valueOf(TGT_LANG_OPTIONS, label),
                                },
                            })
                        }
                    />
                }
            />
            <SubtitleDisplayMode sub={sub} update={update} />
        </div>
    );
}

type AppSettingsSourceLang = 'auto' | 'en' | 'ja' | 'ko' | 'fr' | 'de' | 'es' | 'zh-TW' | 'zh-CN';

/* ════════════════════════════════════════════════════════════════
 * PCloud — 雲端 AI 助理
 * ════════════════════════════════════════════════════════════════ */

interface ProviderInfo {
    id: string;
    name: string;
    auth: string;
    desc: string;
    sub: string;
    active?: boolean;
    icon: ReactNode;
    /** Brand tint for the icon slot. */
    iconColor: string;
    /** When true the action button opens a multi-mode setup modal rather than a single button. */
    multiMode?: boolean;
}

const PROVIDERS: ProviderInfo[] = [
    {
        id: 'github-models',
        name: 'GitHub Models',
        auth: 'PAT (models:read)',
        desc: 'Copilot Pro / Business / Enterprise 訂閱包含額度',
        sub: 'GPT-4.1 / Claude / Llama',
        icon: <GitHubIcon size={26} />,
        iconColor: 'var(--h18-text)',
    },
    {
        id: 'openai',
        name: 'OpenAI',
        auth: 'ChatGPT 訂閱 (OAuth)',
        desc: '登入 ChatGPT Plus / Pro，暫不支援 OpenAI API key',
        sub: 'ChatGPT 訂閱',
        icon: <OpenAIIcon size={26} />,
        iconColor: '#10a37f',
        multiMode: true,
    },
    {
        id: LOCAL_PROVIDER_ID,
        name: '本機 AI',
        auth: 'localhost · 無需金鑰',
        desc: '透過本機伺服器或 SSH 通道使用自己的模型',
        sub: 'OpenAI 相容 API',
        icon: <GenericProviderIcon size={26} />,
        iconColor: 'var(--h18-accent)',
    },
];

function currentUsage() {
    return usageTracker.totals().reduce((total, row) => ({
        calls: total.calls + row.calls,
        input: total.input + row.inputTokens,
        output: total.output + row.outputTokens,
    }), { calls: 0, input: 0, output: 0 });
}

export function PCloud() {
    const { settings, update } = useAppSettings();
    const [usage, setUsage] = useState(currentUsage);
    useEffect(() => {
        const refresh = () => setUsage(currentUsage());
        const unsubscribe = usageTracker.subscribe(refresh);
        const timer = window.setInterval(refresh, 60_000);
        return () => {
            unsubscribe();
            window.clearInterval(timer);
        };
    }, []);

    const [activeId, setActiveId] = useState(getDefaultProvider);
    useEffect(() => {
        const refresh = () => setActiveId(getDefaultProvider());
        window.addEventListener(PROVIDER_STATUS_EVT, refresh);
        return () => window.removeEventListener(PROVIDER_STATUS_EVT, refresh);
    }, []);
    const [setupId, setSetupId] = useState<string | null>(null);
    const setupProvider = setupId ? PROVIDERS.find((p) => p.id === setupId) ?? null : null;

    return (
        <div>
            <PHeader
                title="雲端 AI 助理"
                hint="選擇雲端或本機模型，供摘要、問答、關鍵字、課綱和 PDF 文字辨識使用。"
            />

            <PHead first>Default Provider</PHead>
            <div className={s.providerGrid}>
                {PROVIDERS.map((p) => (
                    <ProviderCard
                        key={p.id}
                        p={{ ...p, active: activeId === (p.id === 'openai' ? 'chatgpt-oauth' : p.id) }}
                        onSetup={() => setSetupId(p.id)}
                    />
                ))}
            </div>

            <PHead>PDF 文字辨識</PHead>
            <PRow
                label="使用視覺模型辨識投影片"
                hint="建立索引時，會將頁面圖片送到選定的視覺模型。關閉或沒有可用模型時，只擷取 PDF 文字層。"
                right={
                    <PToggle
                        label="使用視覺模型辨識投影片"
                        on={settings?.ocr?.mode !== 'off'}
                        onChange={(on) => update({ ocr: { mode: on ? 'auto' : 'off' } })}
                    />
                }
            />

            <PHead>過去 24 小時的 AI 用量</PHead>
            <p className={s.modalHelp}>
                只統計本機記錄到的用量，部分模型不會回傳 token 數量。
            </p>
            <div className={s.usageGrid}>
                <UsageStat label="呼叫紀錄" value={usage.calls.toLocaleString()} sub="次" />
                <UsageStat label="輸入" value={usage.input.toLocaleString()} sub="tokens" />
                <UsageStat label="輸出" value={usage.output.toLocaleString()} sub="tokens" />
                <UsageStat label="總計" value={(usage.input + usage.output).toLocaleString()} sub="tokens" />
            </div>

            {setupProvider && (
                <ProviderSetupModal
                    provider={setupProvider}
                    onClose={() => setSetupId(null)}
                />
            )}
        </div>
    );
}

function ProviderCard({ p, onSetup }: { p: ProviderInfo; onSetup: () => void }) {
    const status = useProviderStatus(p.id);
    const configured = status.startsWith('已設定');

    const actionLabel = !configured
        ? p.multiMode
            ? '設定…'
            : p.auth.includes('OAuth')
              ? '登入'
              : '設定'
        : '管理';

    return (
        <div role="group" aria-label={p.name} className={`${s.providerCard} ${p.active ? s.providerCardActive : ''}`}>
            <div className={s.providerHead}>
                <div
                    className={s.providerIcon}
                    style={{ color: p.iconColor }}
                    aria-hidden
                >
                    {p.icon}
                </div>
                <div className={s.providerHeadText}>
                    <div className={s.providerName}>
                        {p.name}
                        {p.active && <span className={s.providerDefaultPill}>DEFAULT</span>}
                    </div>
                    <div className={s.providerSubInline}>{p.sub}</div>
                </div>
            </div>
            <div className={s.providerDesc}>{p.desc}</div>
            <div className={s.providerMeta}>
                <span>{p.auth}</span>
            </div>
            <div className={s.providerStatusRow}>
                <span
                    className={
                        configured
                            ? s.providerStatusGood
                            : s.providerStatusOff
                    }
                >
                    {status}
                </span>
                <PBtn primary={!configured} onClick={onSetup}>
                    {actionLabel}
                </PBtn>
            </div>
        </div>
    );
}

/* ────────── ProviderSetupModal ───────── */

function ProviderSetupModal({
    provider,
    onClose,
}: {
    provider: ProviderInfo;
    onClose: () => void;
}) {
    // Determine starting mode based on what's already configured
    const initialMode: 'choose' | 'apikey' | 'oauth' = (() => {
        if (!provider.multiMode) return 'apikey';
        if (keyStore.has('chatgpt-oauth', 'accessToken')) return 'oauth';
        if (keyStore.has(provider.id, 'apiKey')) return 'apikey';
        return 'choose';
    })();

    const [mode, setMode] = useState<'choose' | 'apikey' | 'oauth'>(initialMode);
    // Do not copy a stored token into the DOM when the user opens 管理.
    const [apiKey, setApiKey] = useState('');
    const [endpoint, setEndpoint] = useState(
        () => keyStore.get('azure', 'endpoint') || '',
    );
    const [oauthState, setOauthState] = useState<
        'idle' | 'pending' | 'error' | 'done'
    >(keyStore.has('chatgpt-oauth', 'accessToken') ? 'done' : 'idle');
    const [oauthError, setOauthError] = useState<string | null>(null);
    const [saveError, setSaveError] = useState<string | null>(null);
    const oauthProviderRef = useRef<ChatGPTOAuthProvider | null>(null);

    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            if (e.key === 'Escape' && oauthState !== 'pending') onClose();
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [onClose, oauthState]);

    // Cancel any in-flight OAuth on unmount
    useEffect(() => {
        return () => {
            const pending = oauthProviderRef.current;
            oauthProviderRef.current = null;
            void pending?.cancelSignIn();
        };
    }, []);

    const isAzure = provider.id === 'azure';
    const apiKeyField = PROVIDER_FIELDS[provider.id] || 'apiKey';
    const apiKeyConfigured = keyStore.has(provider.id, apiKeyField);
    const oauthConfigured = keyStore.has('chatgpt-oauth', 'accessToken');

    const handleSaveApiKey = () => {
        setSaveError(null);
        try {
            const trimmed = apiKey.trim();
            if (trimmed) {
                keyStore.set(provider.id, apiKeyField, trimmed);
                if (keyStore.get(provider.id, apiKeyField) !== trimmed) {
                    throw new Error('無法儲存金鑰，請檢查本機儲存空間。');
                }
            }
            if (provider.id === 'github-models') {
                if (!keyStore.has(provider.id, apiKeyField)) return;
                setDefaultProvider(provider.id);
                if (getDefaultProvider() !== provider.id) throw new Error('無法變更預設服務。');
            }
            if (isAzure) {
                const ep = endpoint.trim();
                if (ep) keyStore.set('azure', 'endpoint', ep);
                else keyStore.clear('azure', 'endpoint');
            }
            dispatchProviderStatusChange();
            onClose();
        } catch (err) {
            console.error('[ProviderSetup] save apiKey failed:', err);
            setSaveError(
                (err as Error)?.message || '儲存失敗 — 詳見 console。',
            );
        }
    };

    const handleClearApiKey = () => {
        keyStore.clear(provider.id, apiKeyField);
        if (keyStore.has(provider.id, apiKeyField)) {
            setSaveError('無法清除金鑰，請檢查本機儲存空間。');
            return;
        }
        setSaveError(null);
        if (getDefaultProvider() === provider.id) setDefaultProvider(null);
        if (isAzure) keyStore.clear('azure', 'endpoint');
        setApiKey('');
        if (isAzure) setEndpoint('');
        dispatchProviderStatusChange();
    };

    const handleStartOAuth = async () => {
        setOauthState('pending');
        setOauthError(null);
        const oauthProvider = new ChatGPTOAuthProvider();
        oauthProviderRef.current = oauthProvider;
        try {
            await oauthProvider.signIn();
            if (oauthProviderRef.current !== oauthProvider) return;
            setDefaultProvider('chatgpt-oauth');
            setOauthState('done');
            dispatchProviderStatusChange();
        } catch (err) {
            if (oauthProviderRef.current !== oauthProvider) return;
            console.error('[ProviderSetup] OAuth signIn failed:', err);
            setOauthState('error');
            setOauthError(
                (err as Error)?.message || '登入失敗或被取消。',
            );
        } finally {
            if (oauthProviderRef.current === oauthProvider) oauthProviderRef.current = null;
        }
    };

    const handleCancelOAuth = async () => {
        const pending = oauthProviderRef.current;
        oauthProviderRef.current = null;
        await pending?.cancelSignIn();
        setOauthState('idle');
        setOauthError('已取消登入。');
    };

    const handleSignOutOAuth = async () => {
        const provider = new ChatGPTOAuthProvider();
        await provider.signOut();
        if (getDefaultProvider() === 'chatgpt-oauth') setDefaultProvider(null);
        setOauthState('idle');
        dispatchProviderStatusChange();
    };

    return (
        <div
            className={s.modalScrim}
            onClick={() => {
                if (oauthState !== 'pending') onClose();
            }}
            role="presentation"
        >
            <div
                className={s.modalCard}
                onClick={(e) => e.stopPropagation()}
                role="dialog"
                aria-modal="true"
                aria-label={`設定 ${provider.name}`}
            >
                <div className={s.modalHead}>
                    <div
                        className={s.providerIcon}
                        style={{ color: provider.iconColor, width: 36, height: 36 }}
                        aria-hidden
                    >
                        {provider.icon || <GenericProviderIcon size={26} />}
                    </div>
                    <div className={s.modalHeadText}>
                        <div className={s.modalTitle}>設定 {provider.name}</div>
                        <div className={s.modalSub}>{provider.desc}</div>
                    </div>
                    <button
                        type="button"
                        onClick={onClose}
                        className={s.modalClose}
                        aria-label="關閉"
                        disabled={oauthState === 'pending'}
                    >
                        ✕
                    </button>
                </div>

                {provider.id === LOCAL_PROVIDER_ID && (
                    <LocalOpenAIForm onChange={() => {
                        dispatchProviderStatusChange();
                        onClose();
                    }} />
                )}

                {provider.multiMode && mode === 'choose' && (
                    <div className={s.modalChoiceGrid}>
                        <button
                            type="button"
                            className={s.modalChoiceCard}
                            disabled={!apiKeyConfigured}
                            onClick={() => setMode('apikey')}
                        >
                            <div className={s.modalChoiceTitle}>
                                API Key（尚未支援）
                                {apiKeyConfigured && (
                                    <span className={s.modalChoiceBadge}>已設定</span>
                                )}
                            </div>
                            <div className={s.modalChoiceDesc}>
                                此版本無法使用 OpenAI Platform 金鑰。已儲存的金鑰可在這裡清除。
                            </div>
                        </button>
                        <button
                            type="button"
                            className={s.modalChoiceCard}
                            onClick={() => setMode('oauth')}
                        >
                            <div className={s.modalChoiceTitle}>
                                ChatGPT 訂閱 (OAuth)
                                {oauthConfigured && (
                                    <span className={s.modalChoiceBadge}>已登入</span>
                                )}
                            </div>
                            <div className={s.modalChoiceDesc}>
                                用瀏覽器登入 ChatGPT Plus / Pro 帳號，走 Codex 流程，訂閱方案內額度共用。
                            </div>
                            <div className={s.modalChoicePill}>訂閱 · 包月</div>
                        </button>
                    </div>
                )}

                {mode === 'apikey' && provider.id === 'openai' && (
                    <div className={s.modalForm}>
                        <p className={s.modalHelp}>此版本尚未支援 OpenAI API key，請使用 ChatGPT 訂閱。</p>
                        {saveError && <div role="alert" className={s.modalErrorBox}>{saveError}</div>}
                        <div className={s.modalActions}>
                            {apiKeyConfigured && (
                                <PBtn danger onClick={handleClearApiKey}>清除已存的 key</PBtn>
                            )}
                            <PBtn primary onClick={() => setMode('oauth')}>使用 ChatGPT 訂閱</PBtn>
                        </div>
                    </div>
                )}

                {mode === 'apikey' && provider.id !== 'openai' && provider.id !== LOCAL_PROVIDER_ID && (
                    <div className={s.modalForm}>
                        {isAzure && (
                            <label className={s.modalField}>
                                <span className={s.modalLabel}>Endpoint</span>
                                <PInput
                                    placeholder="https://your-resource.openai.azure.com"
                                    value={endpoint}
                                    onChange={setEndpoint}
                                    monospace
                                    wide
                                />
                            </label>
                        )}
                        <label className={s.modalField}>
                            <span className={s.modalLabel}>API Key</span>
                            <PInput
                                secret
                                placeholder={apiKeyConfigured ? '已儲存，留空可沿用原金鑰' :
                                    provider.id === 'openai'
                                        ? 'sk-...'
                                        : provider.id === 'anthropic'
                                          ? 'sk-ant-...'
                                          : provider.id === 'gemini'
                                            ? 'AIza...'
                                            : provider.id === 'github-models'
                                              ? 'ghp_...'
                                              : 'azure key'
                                }
                                value={apiKey}
                                onChange={setApiKey}
                                monospace
                                wide
                            />
                        </label>
                        <p className={s.modalHelp}>
                            金鑰儲存在本機，連線時會傳給 GitHub 驗證身分。
                            設為預設後，自動摘要與問答會將相關課堂文字傳給 GitHub Models。
                        </p>
                        {saveError && (
                            <div role="alert" className={s.modalErrorBox}>⚠ {saveError}</div>
                        )}
                        <div className={s.modalActions}>
                            {provider.multiMode && (
                                <PBtn onClick={() => setMode('choose')}>← 換個方式</PBtn>
                            )}
                            {apiKeyConfigured && (
                                <PBtn danger onClick={handleClearApiKey}>
                                    清除已存的 key
                                </PBtn>
                            )}
                            <div style={{ flex: 1 }} />
                            <PBtn onClick={onClose}>取消</PBtn>
                            <PBtn
                                primary
                                onClick={handleSaveApiKey}
                                disabled={!apiKey.trim() && !apiKeyConfigured}
                            >
                                儲存並設為預設
                            </PBtn>
                        </div>
                    </div>
                )}

                {mode === 'oauth' && (
                    <div className={s.modalForm}>
                        <div className={s.modalOauthBox}>
                            <div className={s.modalOauthTitle}>
                                {oauthState === 'done'
                                    ? '✓ 已登入 ChatGPT 帳號'
                                    : '使用 ChatGPT 帳號登入'}
                            </div>
                            <div className={s.modalOauthDesc}>
                                {oauthState === 'pending' ? (
                                    <>
                                        瀏覽器已開啟 OpenAI 登入頁。請在那邊完成授權，這個視窗會自動繼續。
                                        <br />
                                        授權超時 5 分鐘會自動失敗。
                                    </>
                                ) : oauthState === 'done' ? (
                                    <>
                                        ChatGPT access token 已存在本機。摘要 / Q&A 會走訂閱方案額度。
                                        如果要換帳號或斷開，按下方「登出」。
                                    </>
                                ) : (
                                    <>
                                        此功能使用非官方的 Codex 登入流程。授權後，憑證會儲存在本機，
                                        自動摘要與問答會將相關課堂文字傳給 OpenAI。
                                    </>
                                )}
                            </div>
                            <div className={s.modalOauthHint}>
                                {oauthState === 'pending'
                                    ? '⟳ 等待瀏覽器完成…'
                                    : '需要 ChatGPT Plus 或 Pro 帳號 · 不會看到密碼'}
                            </div>
                        </div>
                        {oauthError && (
                            <div className={s.modalErrorBox}>⚠ {oauthError}</div>
                        )}
                        <div className={s.modalActions}>
                            {provider.multiMode && oauthState !== 'pending' && (
                                <PBtn onClick={() => setMode('choose')}>← 換個方式</PBtn>
                            )}
                            {oauthState === 'done' && (
                                <PBtn danger onClick={handleSignOutOAuth}>
                                    登出
                                </PBtn>
                            )}
                            <div style={{ flex: 1 }} />
                            {oauthState === 'pending' ? (
                                <PBtn danger onClick={handleCancelOAuth}>
                                    取消登入
                                </PBtn>
                            ) : oauthState === 'done' ? (
                                <PBtn primary onClick={() => {
                                    setDefaultProvider('chatgpt-oauth');
                                    dispatchProviderStatusChange();
                                    onClose();
                                }}>
                                    設為預設
                                </PBtn>
                            ) : (
                                <>
                                    <PBtn onClick={onClose}>取消</PBtn>
                                    <PBtn primary onClick={handleStartOAuth}>
                                        開啟登入
                                    </PBtn>
                                </>
                            )}
                        </div>
                    </div>
                )}
            </div>
        </div>
    );
}

function UsageStat({ label, value, sub }: { label: string; value: string; sub: string }) {
    return (
        <div className={s.usageCard}>
            <div className={s.usageLabel}>{label}</div>
            <div className={s.usageValue}>{value}</div>
            <div className={s.usageSub}>{sub}</div>
        </div>
    );
}

/* ════════════════════════════════════════════════════════════════
 * PAppearance — 介面與顯示
 * ════════════════════════════════════════════════════════════════ */

const HOME_LAYOUT_OPTS: { v: Variant; t: string; d: string }[] = [
    { v: 'A', t: '預設模式', d: '小週曆 + Inbox 主視，右側課程預覽' },
    { v: 'B', t: 'Inbox 為主', d: 'Inbox 滿版主視，右側今日 + 預覽' },
    { v: 'C', t: '行事曆為主', d: '大週曆主視，右側 Inbox' },
];

export function PAppearance({
    effectiveTheme,
    onToggleTheme,
}: {
    effectiveTheme: 'light' | 'dark';
    onToggleTheme: () => void;
    applyTheme: (t: 'light' | 'dark') => void;
}) {
    const { settings, update } = useAppSettings();
    const appearance = settings?.appearance || {};
    const homeLayout: Variant = (appearance.layout as Variant) || 'A';
    const homeOpt =
        HOME_LAYOUT_OPTS.find((o) => o.v === homeLayout) || HOME_LAYOUT_OPTS[0];
    const followSystem = appearance.themeMode === 'system';
    return (
        <div>
            <PHeader
                title="介面與顯示"
                hint="調整首頁佈局和主題。"
            />

            {/* 主頁佈局 SVG preview + 3-card switch */}
            <PHead first>主頁佈局</PHead>
            <p
                style={{
                    fontSize: 11,
                    color: 'var(--h18-text-dim)',
                    margin: '4px 0 12px',
                    lineHeight: 1.55,
                }}
            >
                切換首頁的三欄排版方式。下方預覽會即時更新，按下也會立刻套用，回到首頁就能看到。
            </p>

            <div className={s.layoutPreviewBox}>
                <div key={homeLayout} className={s.layoutPreviewInner}>
                    <LayoutPreviewSVG
                        kind="home"
                        variant={homeLayout}
                        theme={effectiveTheme}
                    />
                </div>
                <div className={s.layoutPreviewCaption}>
                    <div className={s.layoutPreviewEyebrow}>
                        預覽 · LAYOUT {homeLayout}
                    </div>
                    <div className={s.layoutPreviewTitle}>{homeOpt.t}</div>
                    <div className={s.layoutPreviewDesc}>{homeOpt.d}</div>
                </div>
            </div>

            <div className={s.layoutCards}>
                {HOME_LAYOUT_OPTS.map((opt) => (
                    <button
                        key={opt.v}
                        type="button"
                        className={`${s.layoutCard} ${homeLayout === opt.v ? s.layoutCardActive : ''}`}
                        onClick={() =>
                            update({
                                appearance: {
                                    ...(settings?.appearance || {}),
                                    layout: opt.v,
                                },
                            })
                        }
                    >
                        <span className={s.layoutCardLetter}>{opt.v}</span>
                        <span className={s.layoutCardTitle}>{opt.t}</span>
                    </button>
                ))}
            </div>

            {/* 主題 */}
            <PHead>主題</PHead>
            <PRow
                label="主題模式"
                hint={`目前：${effectiveTheme === 'dark' ? '暗色' : '明亮'}。${keymapService.getDisplayLabel('toggleTheme')} 也可即時切換。`}
                right={
                    <PSeg
                        value={effectiveTheme}
                        onChange={(v) => {
                            if (v !== effectiveTheme) onToggleTheme();
                        }}
                        options={[
                            { value: 'light', label: '☀ 亮色' },
                            { value: 'dark', label: '☾ 深色' },
                        ]}
                    />
                }
            />
            <PRow
                label="跟隨系統"
                hint="自動跟隨系統切換亮色或深色主題。"
                right={
                    <PToggle
                        label="跟隨系統"
                        on={followSystem}
                        onChange={(v) =>
                            update({
                                appearance: {
                                    ...appearance,
                                    themeMode: v ? 'system' : effectiveTheme,
                                },
                            })
                        }
                    />
                }
            />
        </div>
    );
}

/* ════════════════════════════════════════════════════════════════
 * PKeyboard — 鍵盤快捷鍵 (Phase 7 Sprint 3 R2 · S3a-2)
 *
 * Single source of truth for shortcut display + capture. Each row
 * shows the OS-aware label from keymapService; clicking the chip
 * enters capture mode where the next keypress is serialised via
 * `comboFromEvent` and committed through `keymapService.set`.
 *
 * Conflict handling: `set` throws if the combo collides with another
 * action, surfaced as a `toast.warning` (lazy import to avoid
 * coupling the panel to toastService at load time).
 * ════════════════════════════════════════════════════════════════ */

const ACTION_LABELS: Record<ActionId, string> = {
    search: '搜尋',
    toggleAiDock: '開關 AI 對話',
    newCourse: '新增課程',
    goHome: '回首頁',
    goProfile: '個人資料',
    toggleTheme: '切換主題',
    floatingNotes: '浮動筆記',
};

// Stable display order — matches DEFAULT_KEYMAP declaration order in
// the contract, which itself follows perceived importance.
const ACTION_ORDER: ActionId[] = [
    'search',
    'toggleAiDock',
    'newCourse',
    'goHome',
    'goProfile',
    'toggleTheme',
    'floatingNotes',
];

export function PKeyboard() {
    // Bump on subscribe to force re-render when ANY binding changes
    // (including ones outside the row currently being edited).
    const [, setVersion] = useState(0);
    const [capturing, setCapturing] = useState<ActionId | null>(null);

    useEffect(() => {
        return keymapService.subscribe(() => setVersion((v) => v + 1));
    }, []);

    const handleStartCapture = (actionId: ActionId) => {
        setCapturing(actionId);
    };

    const handleKeyDownCapture = (e: React.KeyboardEvent) => {
        if (!capturing) return;
        e.preventDefault();
        e.stopPropagation();
        if (e.key === 'Escape') {
            setCapturing(null);
            return;
        }
        // Standalone modifier presses fire keydown too — wait for the
        // actual non-modifier key.
        if (['Control', 'Meta', 'Shift', 'Alt'].includes(e.key)) return;

        const combo = comboFromEvent(e.nativeEvent);
        try {
            keymapService.set(capturing, combo);
            setCapturing(null);
        } catch (err) {
            // Conflict — surface as a non-blocking warning toast and
            // stay in capture mode so the user can try again.
            void import('../../services/toastService').then(
                ({ toastService }) => {
                    toastService.warning('快捷鍵衝突', String(err));
                },
            );
        }
    };

    const handleReset = (actionId: ActionId) => {
        keymapService.reset(actionId);
    };

    const isOverridden = (id: ActionId) =>
        keymapService.getCombo(id) !== DEFAULT_KEYMAP[id];

    return (
        <div onKeyDown={handleKeyDownCapture} tabIndex={-1}>
            <PHeader
                title="鍵盤快捷鍵"
                hint="點選目前的快捷鍵，再按下新的組合鍵。按 Esc 取消。"
            />

            <PHead first>動作綁定</PHead>
            <div className={s.kbdList}>
                {ACTION_ORDER.map((id) => (
                    <div key={id} className={s.kbdRow}>
                        <span className={s.kbdLabel}>{ACTION_LABELS[id]}</span>

                        {capturing === id ? (
                            <span className={s.kbdCapturing}>
                                按下新快捷鍵…
                            </span>
                        ) : (
                            <button
                                type="button"
                                className={s.kbdChip}
                                onClick={() => handleStartCapture(id)}
                            >
                                {keymapService.getDisplayLabel(id)}
                            </button>
                        )}

                        {isOverridden(id) && capturing !== id && (
                            <button
                                type="button"
                                className={s.kbdReset}
                                onClick={() => handleReset(id)}
                            >
                                重設
                            </button>
                        )}
                    </div>
                ))}
            </div>
        </div>
    );
}

/* ════════════════════════════════════════════════════════════════
 * PAudio — 音訊與字幕
 * ════════════════════════════════════════════════════════════════ */

const FONT_SIZE_OPTIONS = [
    { value: 12, label: '小' },
    { value: 16, label: '標準' },
    { value: 20, label: '大' },
    { value: 26, label: '超大' },
] as const;

export function PAudio() {
    const { settings, update } = useAppSettings();
    const sub = settings?.subtitle;
    const audioCfg = settings?.audio;

    const [input, setInput] = useState(() => audioDeviceService.getSnapshot());
    const [requesting, setRequesting] = useState(false);
    const [permissionError, setPermissionError] = useState('');
    useEffect(() => audioDeviceService.subscribe(snapshot => {
        setInput(snapshot);
        if (snapshot.hasPermissionDetails) setPermissionError('');
    }), []);

    const requestPermission = async () => {
        setRequesting(true);
        setPermissionError('');
        try {
            await audioDeviceService.requestMicrophonePermission();
        } catch (error) {
            setPermissionError(error instanceof Error ? error.message : '無法取得麥克風權限。');
        } finally {
            setRequesting(false);
        }
    };

    const devices = input.devices.filter(d => d.deviceId && d.deviceId !== 'default');
    const preferred = input.preferredDeviceId || audioCfg?.device_id;
    const currentDevice = devices.some(d => d.deviceId === preferred) ? preferred : '';
    const selectDevice = async (id: string) => {
        // Recording reads the live service cache. Persist through the same
        // settings hook as the other controls so the panel also stays in sync.
        await audioDeviceService.setPreferredDevice(id || undefined, { persist: false });
        await update({
            audio: {
                sample_rate: 16000,
                chunk_duration: 2,
                ...audioCfg,
                device_id: id || undefined,
            },
        });
    };

    const fontSize = sub?.font_size ?? 16;
    const fontLabel =
        FONT_SIZE_OPTIONS.find((o) => o.value === fontSize)?.label || '標準';

    return (
        <div>
            <PHeader
                title="音訊與字幕"
                hint="選擇錄音用的麥克風，調整字幕字級與雙語顯示。"
            />

            <PHead first>麥克風</PHead>
            {!input.hasPermissionDetails && (
                <PRow
                    label="麥克風權限"
                    hint={permissionError || (
                        input.permissionState === 'denied' ? microphonePermissionHelp()
                        : '允許存取後可查看裝置名稱。檢查完成就會停止使用麥克風。'
                    )}
                    right={
                        <PBtn onClick={requestPermission} disabled={requesting}>
                            {requesting ? '檢查中…' : '檢查麥克風權限'}
                        </PBtn>
                    }
                />
            )}
            <PRow
                label="輸入裝置"
                hint="新的選擇會在下次錄音時生效。"
                right={
                    <select
                        aria-label="輸入裝置"
                        className={s.select}
                        style={{ maxWidth: 'min(300px, 36vw)' }}
                        value={currentDevice}
                        onChange={e => void selectDevice(e.target.value)}
                    >
                        <option value="">系統預設裝置</option>
                        {devices.map(d => (
                            <option key={d.deviceId} value={d.deviceId}>{d.label}</option>
                        ))}
                    </select>
                }
            />
            <PRow
                label="輸入裝置變更提醒"
                hint="錄音期間若偵測到麥克風變更，顯示提醒。"
                right={
                    <PToggle
                        label="輸入裝置變更提醒"
                        on={audioCfg?.auto_switch_detection !== false}
                        onChange={(v) =>
                            update({
                                audio: {
                                    sample_rate: 16000,
                                    chunk_duration: 2,
                                    ...audioCfg,
                                    auto_switch_detection: v,
                                },
                            })
                        }
                    />
                }
            />

            <PHead>字幕外觀</PHead>
            <PRow
                label="字幕字級"
                right={
                    <PSelect
                        value={fontLabel}
                        options={FONT_SIZE_OPTIONS.map((o) => o.label)}
                        onChange={(label) => {
                            const sel = FONT_SIZE_OPTIONS.find((o) => o.label === label);
                            if (!sel) return;
                            update({
                                subtitle: {
                                    ...(sub || {
                                        font_color: '#fff',
                                        background_opacity: 0.6,
                                        position: 'bottom',
                                        display_mode: 'both',
                                    }),
                                    font_size: sel.value,
                                },
                            });
                        }}
                    />
                }
            />
            <SubtitleDisplayMode sub={sub} update={update} />
        </div>
    );
}

/* ════════════════════════════════════════════════════════════════
 * PData — 匯入匯出 + 回收桶 (Phase 7 Sprint 3 R3 / S3f)
 *
 * 垃圾桶改成階層樹：
 *   - 同一 course 底下被 cascade 軟刪的 lectures group 在一起。
 *   - 課程本身也在垃圾桶 → 顯示「已刪課程」標籤 + course-level 還原鈕。
 *   - lecture 的 parent course 還活著 → 點 lecture 還原會直接 restore_lecture。
 *   - lecture 的 parent course 也在垃圾桶 → 點 lecture 還原前先 confirm
 *     「需要連同課程一起回復」，OK 才呼 restore_course (cascade)。
 *   - bulk: checkbox + 全選 / 還原選取 / 永久刪除選取 (後者目前不支援
 *     by-id，只能等 30 天清掃 — 標 TODO toast)。
 *
 * 對應後端 commands (cp73.0 後)：
 *   list_trashed_lectures(userId: null), list_deleted_courses(userId),
 *   restore_lecture(id), restore_course(id) → number,
 *   hard_delete_trashed_older_than(days)。
 *
 * 注意：cp73.0 沒新增 list_trashed_courses；繼續用既有的
 * list_deleted_courses(user_id) — 兩者語意一樣。先嘗試 list_trashed_courses
 * (萬一未來補上)，失敗再 fallback 到 list_deleted_courses。
 * ════════════════════════════════════════════════════════════════ */

interface CourseGroup {
    /** course 在垃圾桶 → Course；course 還活著 → null。 */
    course: Course | null;
    /** 為了顯示 fallback 標題用。 */
    courseId: string;
    lectures: Lecture[];
}

export function PData() {
    const [trashedLectures, setTrashedLectures] = useState<Lecture[]>([]);
    const [trashedCourses, setTrashedCourses] = useState<Course[]>([]);
    const [selected, setSelected] = useState<Set<string>>(new Set());
    const [busy, setBusy] = useState(false);

    const loadTrash = async () => {
        // cp75.19 — pass the current user's id, NOT `null`.
        //
        // Pre-cp75.19 these calls passed `userId: null`, which the Rust
        // handlers fall back to `'default_user'`. The cp75.3 multi-user
        // migration then broke this silently: real users sign in with
        // their own username (e.g. `'alice'`), so their soft-deleted rows
        // live under `user_id = 'alice'` while the trash UI was still
        // querying for `'default_user'` — empty bin every time.
        //
        // The OTHER call sites in this same component (restore /
        // hard-delete / etc., lines further down) already use this
        // `authService.getUser()?.username || 'default_user'` shape;
        // only the LOAD path was missed. So when the user soft-deleted
        // a course, the cascade fired (rows correctly went is_deleted=1
        // under their real user_id), but the bin appeared empty.
        const userId = authService.getUser()?.username || 'default_user';

        const lectures = await invoke<Lecture[]>('list_trashed_lectures', {
            userId,
        }).catch((err) => {
            console.warn('[PData] list_trashed_lectures failed:', err);
            return [] as Lecture[];
        });

        // cp73.0 沒新增 list_trashed_courses；既有 list_deleted_courses(user_id)
        // 同義。先嘗試新名稱（未來可能補），失敗再 fallback。
        const courses = await (async () => {
            try {
                return await invoke<Course[]>('list_trashed_courses', {
                    userId,
                });
            } catch {
                try {
                    return await invoke<Course[]>('list_deleted_courses', {
                        userId,
                    });
                } catch (err) {
                    console.warn('[PData] list_deleted_courses failed:', err);
                    return [] as Course[];
                }
            }
        })();

        setTrashedLectures(lectures || []);
        setTrashedCourses(courses || []);
    };

    useEffect(() => {
        void loadTrash();
    }, []);

    /** group lectures by course_id, attach trashed-course meta if any. */
    const groupedView = useMemo<CourseGroup[]>(() => {
        const byCourse = new Map<string, CourseGroup>();
        for (const lec of trashedLectures) {
            const key = lec.course_id;
            let g = byCourse.get(key);
            if (!g) {
                const trashedCourse =
                    trashedCourses.find((c) => c.id === key) || null;
                g = { course: trashedCourse, courseId: key, lectures: [] };
                byCourse.set(key, g);
            }
            g.lectures.push(lec);
        }
        // courses that are themselves trashed but had no trashed lectures
        for (const c of trashedCourses) {
            if (!byCourse.has(c.id)) {
                byCourse.set(c.id, {
                    course: c,
                    courseId: c.id,
                    lectures: [],
                });
            }
        }
        return Array.from(byCourse.values());
    }, [trashedLectures, trashedCourses]);

    const totalCount = trashedLectures.length + trashedCourses.length;

    const allIds = useMemo(() => {
        const ids = new Set<string>();
        trashedLectures.forEach((l) => ids.add(l.id));
        trashedCourses.forEach((c) => ids.add(c.id));
        return ids;
    }, [trashedLectures, trashedCourses]);

    const toggleSelect = (id: string) => {
        setSelected((prev) => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
        });
    };

    const handleSelectAll = () => {
        // toggle: 已全選 → 清空；否則全選
        setSelected((prev) =>
            prev.size === allIds.size && allIds.size > 0
                ? new Set()
                : new Set(allIds),
        );
    };

    const handleRestoreLecture = async (lecture: Lecture) => {
        if (busy) return;
        const isCourseDead = trashedCourses.some(
            (c) => c.id === lecture.course_id,
        );

        if (isCourseDead) {
            const ok = await confirmService.ask({
                title: '需要連同課程一起回復',
                message: `「${lecture.title}」屬於已刪課程。要把整個課程跟所有課堂都救回嗎？`,
                confirmLabel: '一起回復',
                cancelLabel: '取消',
            });
            if (!ok) return;

            setBusy(true);
            try {
                const count = await invoke<number>('restore_course', {
                    id: lecture.course_id,
                    userId: authService.getUser()?.username || 'default_user',
                });
                await loadTrash();
                await reportRestoreCourseOutcome(
                    lecture.course_id,
                    count ?? 0,
                );
                window.dispatchEvent(
                    new CustomEvent('classnote-courses-changed'),
                );
            } catch (err) {
                toastService.error('還原失敗', String(err));
            } finally {
                setBusy(false);
            }
            return;
        }

        setBusy(true);
        try {
            await invoke('restore_lecture', {
                id: lecture.id,
                userId: authService.getUser()?.username || 'default_user',
            });
            await loadTrash();
            toastService.success('已還原', `「${lecture.title}」已還原`);
        } catch (err) {
            toastService.error('還原失敗', String(err));
        } finally {
            setBusy(false);
        }
    };

    const handleRestoreCourse = async (course: Course) => {
        if (busy) return;
        setBusy(true);
        try {
            const count = await invoke<number>('restore_course', {
                id: course.id,
                userId: authService.getUser()?.username || 'default_user',
            });
            await loadTrash();
            await reportRestoreCourseOutcome(
                course.id,
                count ?? 0,
                course.title,
            );
            window.dispatchEvent(new CustomEvent('classnote-courses-changed'));
        } catch (err) {
            toastService.error('還原失敗', String(err));
        } finally {
            setBusy(false);
        }
    };

    /**
     * cp75.27 P1-G — surface a warning toast (instead of the plain
     * "課程已還原" success) when `restore_course` returned successfully
     * but lectures that were INDEPENDENTLY trashed before the course
     * delete remain in the bin. Pre-cp75.27 the user got a green toast
     * and was confused about why some lectures didn't reappear.
     *
     * The Rust side (`list_trashed_lectures_in_course`) is the source
     * of truth for "what's still in the bin under this course". We
     * call it AFTER restore so the response reflects post-restore
     * state — anything left is genuinely orphaned trash that needs a
     * second, lecture-level restore action from the user.
     */
    const reportRestoreCourseOutcome = async (
        courseId: string,
        restoredCount: number,
        courseTitle?: string,
    ): Promise<void> => {
        const userId = authService.getUser()?.username || 'default_user';
        let remaining: Lecture[] = [];
        try {
            remaining = await invoke<Lecture[]>(
                'list_trashed_lectures_in_course',
                { courseId, userId },
            );
        } catch (err) {
            // Don't block the success path on a query failure — the
            // restore itself succeeded, the warning is best-effort.
            console.warn(
                '[PData] list_trashed_lectures_in_course failed:',
                err,
            );
        }

        if (remaining.length > 0) {
            const titlePart = courseTitle ? `「${courseTitle}」` : '';
            toastService.warning(
                `課程${titlePart}已還原，但有 ${remaining.length} 堂課堂仍在垃圾桶`,
                '這些課堂是先前單獨刪除的，需到「個人 → 資料 → 垃圾桶」單獨還原。',
            );
        } else {
            const titlePart = courseTitle ? `「${courseTitle}」` : '';
            toastService.success(
                '已還原',
                `課程${titlePart}與 ${restoredCount} 個課堂已還原`,
            );
        }
    };

    const handleBulkRestore = async () => {
        if (busy || selected.size === 0) return;
        setBusy(true);
        const initialSize = selected.size;
        try {
            // Step 1: courses 先 — 它們會 cascade 把自己底下的 lectures 帶回，
            // 之後 lectures 那一步就只剩 parent-course-alive 那批。
            const courseIds = trashedCourses
                .map((c) => c.id)
                .filter((id) => selected.has(id));
            const restoredViaCourse = new Set<string>();
            for (const cid of courseIds) {
                try {
                    await invoke<number>('restore_course', {
                        id: cid,
                        userId: authService.getUser()?.username || 'default_user',
                    });
                    restoredViaCourse.add(cid);
                    // lectures whose course was just restored are now alive again
                    for (const lec of trashedLectures) {
                        if (lec.course_id === cid) {
                            restoredViaCourse.add(lec.id);
                        }
                    }
                } catch (err) {
                    console.warn(`[PData] restore_course ${cid} failed:`, err);
                }
            }

            // Step 2: lectures 還沒被 cascade 帶回的 (parent course alive)。
            const lectureIds = trashedLectures
                .map((l) => l.id)
                .filter(
                    (id) => selected.has(id) && !restoredViaCourse.has(id),
                );
            for (const lid of lectureIds) {
                try {
                    await invoke('restore_lecture', {
                        id: lid,
                        userId: authService.getUser()?.username || 'default_user',
                    });
                } catch (err) {
                    console.warn(`[PData] restore_lecture ${lid} failed:`, err);
                }
            }

            await loadTrash();
            setSelected(new Set());
            toastService.success(
                '批次還原完成',
                `${initialSize} 個項目已處理`,
            );
            window.dispatchEvent(new CustomEvent('classnote-courses-changed'));
        } finally {
            setBusy(false);
        }
    };

    const handleBulkPermanentDelete = async () => {
        // Phase 7 cp74.1: hard_delete_lectures_by_ids Tauri command 已加。
        // 課程目前沒提供獨立的 by-id 永久刪除（cascade 從課堂端帶；30 天
        // 清掃在 boot 時批次跑）。本版只處理 lecture ids，selected 集合
        // 內的 course id 跳過 + toast 提示。
        const lectureIdsToPurge: string[] = [];
        const courseIdsSkipped: string[] = [];
        for (const id of selected) {
            const isCourse = trashedCourses.some((c) => c.id === id);
            if (isCourse) courseIdsSkipped.push(id);
            else lectureIdsToPurge.push(id);
        }

        if (lectureIdsToPurge.length === 0) {
            toastService.warning(
                '沒有可永久刪除的課堂',
                '目前選取只有課程，課程的永久刪除請等 30 天清掃或先還原後再刪。',
            );
            return;
        }

        const ok = await confirmService.ask({
            title: '永久刪除選取',
            message: `${lectureIdsToPurge.length} 個課堂將被永久刪除（含字幕、摘要、索引），無法回復。${
                courseIdsSkipped.length > 0
                    ? `\n（${courseIdsSkipped.length} 個課程會略過 — 課程級永久刪除請等 30 天清掃。）`
                    : ''
            }`,
            confirmLabel: '永久刪除',
            cancelLabel: '取消',
            variant: 'danger',
        });
        if (!ok) return;

        try {
            const purged = await invoke<string[]>(
                'hard_delete_lectures_by_ids',
                {
                    ids: lectureIdsToPurge,
                    userId: authService.getUser()?.username || 'default_user',
                },
            );
            setSelected(new Set());
            await loadTrash();
            toastService.success(
                '已永久刪除',
                `${purged.length} 個課堂已從垃圾桶清除`,
            );
            window.dispatchEvent(new CustomEvent('classnote-courses-changed'));
        } catch (err) {
            toastService.error('永久刪除失敗', String(err));
        }
    };

    const handleArchive = async (action: 'export' | 'import') => {
        if (busy) return;
        setBusy(true);
        try {
            const archive = await import('../../services/lectureArchive');
            if (action === 'export') {
                if (await archive.exportLectureArchive()) {
                    toastService.success('文字備份已匯出', '請妥善保管這份未加密的 JSON 檔。');
                }
            } else {
                const count = await archive.importLectureArchive();
                if (count !== null) {
                    toastService.success('已匯入文字備份', `新增 ${count} 堂課，原資料已保留。`);
                }
            }
        } catch (err) {
            toastService.error(action === 'export' ? '匯出失敗' : '匯入失敗', String(err));
        } finally {
            setBusy(false);
        }
    };

    return (
        <div>
            <PHeader
                title="資料管理"
                hint="備份課堂文字，或從回收桶還原已刪除的課程和課堂。"
            />

            <PHead first>文字備份</PHead>
            <PRow
                label="匯出 JSON"
                hint="包含目前帳號的課程、字幕、筆記與摘要。檔案未加密，請妥善保管。不含錄音、PDF、帳號與設定。"
                right={
                    <PBtn disabled={busy} onClick={() => handleArchive('export')}>
                        匯出
                    </PBtn>
                }
            />
            <PRow
                label="匯入 JSON"
                hint="從 ClassNoteAI 文字備份建立新的課程與課堂。重複匯入會新增副本，原資料會保留。"
                right={
                    <PBtn disabled={busy} onClick={() => handleArchive('import')}>
                        選擇檔案
                    </PBtn>
                }
            />

            <PHead>回收桶</PHead>
            <PRow
                label={`垃圾桶 · ${totalCount}`}
                hint="刪除後的課程與課堂暫存於此，30 天後自動清空。已刪課程底下的課堂會一起列出，可以選擇單獨救回課堂或連課程一起回復。"
            >
                {totalCount === 0 ? (
                    <div
                        style={{
                            marginTop: 8,
                            padding: 16,
                            borderRadius: 8,
                            background: 'var(--h18-surface2)',
                            border: '1px dashed var(--h18-border-soft)',
                            color: 'var(--h18-text-dim)',
                            fontSize: 12,
                            textAlign: 'center',
                        }}
                    >
                        回收桶空空。
                    </div>
                ) : (
                    <>
                        {/* bulk action bar */}
                        <div
                            style={{
                                marginTop: 8,
                                display: 'flex',
                                gap: 8,
                                alignItems: 'center',
                                flexWrap: 'wrap',
                            }}
                        >
                            <PBtn onClick={handleSelectAll}>
                                {selected.size > 0
                                    ? `已選 ${selected.size} / ${allIds.size}`
                                    : '全選'}
                            </PBtn>
                            {selected.size > 0 && (
                                <>
                                    <PBtn
                                        primary
                                        disabled={busy}
                                        onClick={handleBulkRestore}
                                    >
                                        還原選取
                                    </PBtn>
                                    <PBtn
                                        danger
                                        disabled={busy}
                                        onClick={handleBulkPermanentDelete}
                                    >
                                        永久刪除選取
                                    </PBtn>
                                </>
                            )}
                        </div>

                        <div
                            className={s.trashList}
                            style={{ marginTop: 10, gap: 8 }}
                        >
                            {groupedView.map((g) => (
                                <div
                                    key={g.courseId}
                                    style={{
                                        border: '1px solid var(--h18-border-soft)',
                                        borderRadius: 8,
                                        padding: 8,
                                        background: 'var(--h18-surface2)',
                                        display: 'flex',
                                        flexDirection: 'column',
                                        gap: 4,
                                    }}
                                >
                                    {/* course header row */}
                                    {g.course ? (
                                        <div
                                            style={{
                                                display: 'grid',
                                                gridTemplateColumns:
                                                    'auto 1fr auto auto',
                                                gap: 10,
                                                alignItems: 'center',
                                                fontSize: 12,
                                                padding: '4px 6px',
                                            }}
                                        >
                                            <input
                                                type="checkbox"
                                                checked={selected.has(g.course.id)}
                                                onChange={() =>
                                                    toggleSelect(g.course!.id)
                                                }
                                                aria-label={`選取課程 ${g.course.title}`}
                                            />
                                            <span
                                                style={{
                                                    color: 'var(--h18-text)',
                                                    overflow: 'hidden',
                                                    textOverflow: 'ellipsis',
                                                    whiteSpace: 'nowrap',
                                                }}
                                            >
                                                {g.course.title}
                                            </span>
                                            <span
                                                style={{
                                                    fontSize: 10,
                                                    padding: '2px 6px',
                                                    borderRadius: 999,
                                                    background:
                                                        'var(--h18-hot-bg, rgba(255,80,80,0.15))',
                                                    color: 'var(--h18-hot, #ff8080)',
                                                }}
                                            >
                                                已刪課程
                                            </span>
                                            <PBtn
                                                disabled={busy}
                                                onClick={() =>
                                                    handleRestoreCourse(
                                                        g.course!,
                                                    )
                                                }
                                            >
                                                還原
                                            </PBtn>
                                        </div>
                                    ) : (
                                        <div
                                            style={{
                                                display: 'grid',
                                                gridTemplateColumns:
                                                    '1fr auto',
                                                gap: 10,
                                                alignItems: 'center',
                                                fontSize: 11,
                                                color: 'var(--h18-text-dim)',
                                                padding: '2px 6px',
                                            }}
                                        >
                                            <span
                                                style={{
                                                    overflow: 'hidden',
                                                    textOverflow: 'ellipsis',
                                                    whiteSpace: 'nowrap',
                                                }}
                                            >
                                                課程：{g.courseId}
                                            </span>
                                            <span
                                                style={{
                                                    fontSize: 10,
                                                    padding: '2px 6px',
                                                    borderRadius: 999,
                                                    background:
                                                        'var(--h18-surface3, rgba(255,255,255,0.04))',
                                                    color: 'var(--h18-text-dim)',
                                                }}
                                            >
                                                課程仍存活
                                            </span>
                                        </div>
                                    )}

                                    {/* lecture children */}
                                    {g.lectures.map((lec) => (
                                        <div
                                            key={lec.id}
                                            style={{
                                                display: 'grid',
                                                gridTemplateColumns:
                                                    'auto 1fr auto auto',
                                                gap: 10,
                                                alignItems: 'center',
                                                fontSize: 12,
                                                padding: '4px 6px 4px 22px',
                                                borderTop:
                                                    '1px dashed var(--h18-border-soft)',
                                            }}
                                        >
                                            <input
                                                type="checkbox"
                                                checked={selected.has(lec.id)}
                                                onChange={() =>
                                                    toggleSelect(lec.id)
                                                }
                                                aria-label={`選取課堂 ${lec.title}`}
                                            />
                                            <span
                                                className={s.trashTitle}
                                                style={{
                                                    overflow: 'hidden',
                                                    textOverflow: 'ellipsis',
                                                    whiteSpace: 'nowrap',
                                                }}
                                            >
                                                {lec.title}
                                            </span>
                                            <span className={s.trashMeta}>
                                                {lec.date?.slice(0, 10) || '—'}
                                            </span>
                                            <PBtn
                                                disabled={busy}
                                                onClick={() =>
                                                    handleRestoreLecture(lec)
                                                }
                                            >
                                                還原
                                            </PBtn>
                                        </div>
                                    ))}
                                </div>
                            ))}
                        </div>
                    </>
                )}
            </PRow>

        </div>
    );
}

/* ════════════════════════════════════════════════════════════════
 * PIntegrations — 第三方平台整合 (Canvas 等)
 * ════════════════════════════════════════════════════════════════ */

export function PIntegrations() {
    const { settings, update } = useAppSettings();
    const calendarRss =
        settings?.integrations?.canvas?.calendar_rss ?? '';
    const integrations = settings?.integrations || {};
    const canvas = integrations.canvas || {};
    const ignoredCourseIds = canvas.ignored_course_ids || [];

    const [pairingState, setPairingState] = useState<{
        canvasCourses: { canvasCourseId: string; fullTitle: string }[];
        localCourses: Course[];
    } | null>(null);
    const [pairingError, setPairingError] = useState<string | null>(null);
    const [pairingBusy, setPairingBusy] = useState(false);

    const handleOpenPairing = async () => {
        if (!calendarRss.trim()) {
            setPairingError('請先填 Calendar URL。');
            return;
        }
        setPairingBusy(true);
        setPairingError(null);
        try {
            const feed = await fetchCalendarFeed(calendarRss.trim());
            saveCanvasCache('calendar:global', feed);
            const localCourses = await storageService.listCourses();
            setPairingState({
                canvasCourses: feed.courses,
                localCourses,
            });
        } catch (err) {
            console.error('[PIntegrations] fetch calendar failed:', err);
            setPairingError(
                (err as Error)?.message || '抓 Canvas 行事曆失敗 — 確認 URL 跟網路。',
            );
        } finally {
            setPairingBusy(false);
        }
    };

    const handleCommit = async (changes: PairingChanges) => {
        // 1. Pair existing local courses → write canvas_course_id
        for (const p of changes.pairExisting) {
            const c = pairingState?.localCourses.find((x) => x.id === p.localCourseId);
            if (!c) continue;
            await storageService.saveCourse({
                ...c,
                canvas_course_id: p.canvasCourseId,
                updated_at: new Date().toISOString(),
            });
        }
        // 2. Create new local courses (light — just title + canvas_course_id)
        for (const n of changes.createNew) {
            const id = crypto.randomUUID();
            const now = new Date().toISOString();
            await storageService.saveCourse({
                id,
                user_id: '',
                title: n.title,
                canvas_course_id: n.canvasCourseId,
                created_at: now,
                updated_at: now,
            });
        }
        // 3. Append to ignored list
        if (changes.ignore.length > 0) {
            const merged = [...new Set([...ignoredCourseIds, ...changes.ignore])];
            await update({
                integrations: {
                    ...integrations,
                    canvas: { ...canvas, ignored_course_ids: merged },
                },
            });
        }
    };

    return (
        <div>
            <PHeader
                title="整合"
                hint="連結 Canvas 行事曆，查看課程活動與作業期限。"
            />

            <PHead first>Canvas</PHead>
            <PRow
                label="Canvas 行事曆連結"
                hint={
                    <>
                        這個連結包含你所有課程的活動和截止日期，請勿分享。
                        <br />
                        到 Canvas → Calendar 頁右下角點「Calendar Feed」即可取得。
                        <br />
                        貼上後按「配對課程」，將 Canvas 課程對應到本機課程。
                    </>
                }
                right={
                    <PInput
                        placeholder="https://canvas.example.edu/feeds/calendars/user_xxx.ics"
                        value={calendarRss}
                        onChange={(v) =>
                            update({
                                integrations: {
                                    ...integrations,
                                    canvas: { ...canvas, calendar_rss: v.trim() || undefined },
                                },
                            })
                        }
                        monospace
                        wide
                    />
                }
            />
            <PRow
                label="配對 Canvas 課程"
                hint={
                    pairingError ? (
                        <span style={{ color: 'var(--h18-hot)' }}>⚠ {pairingError}</span>
                    ) : ignoredCourseIds.length > 0 ? (
                        `已忽略 ${ignoredCourseIds.length} 門課。重新配對時可取消忽略。`
                    ) : (
                        '讀取行事曆後，可逐一選擇配對、新建或忽略課程。'
                    )
                }
                right={
                    <PBtn
                        primary
                        disabled={!calendarRss.trim() || pairingBusy}
                        onClick={handleOpenPairing}
                    >
                        {pairingBusy ? '抓取中…' : '⇄ 配對課程'}
                    </PBtn>
                }
            />

            <PHead>每門課的設定</PHead>
            <p style={{ fontSize: 11, color: 'var(--h18-text-dim)', lineHeight: 1.7, marginTop: 6 }}>
                每門課都有自己的 Canvas 課程公告連結。
                請到該課程的「課程編輯」頁底下「Canvas 公告」卡片填入。
            </p>

            {pairingState && (
                <CanvasPairingWizard
                    canvasCourses={pairingState.canvasCourses}
                    localCourses={pairingState.localCourses}
                    ignoredCourseIds={ignoredCourseIds}
                    onClose={() => setPairingState(null)}
                    onCommit={handleCommit}
                />
            )}
        </div>
    );
}

/* ════════════════════════════════════════════════════════════════
 * PAbout — 關於與更新
 * ════════════════════════════════════════════════════════════════ */

export function PAbout() {
    const { settings, update } = useAppSettings();
    const updates = settings?.updates;
    const promptUpdate = useUpdatePrompt();
    const setPreferences = (patch: { autoCheck?: boolean; autoInstall?: boolean; autoDownload?: boolean }) => {
        const next = { ...updates, ...patch };
        rememberUpdatePreference(next);
        void update({ updates: next });
    };
    const [version, setVersion] = useState<string>('—');
    const [systemInfo, setSystemInfo] = useState<string>('—');
    const [updateState, setUpdateState] = useState<{
        kind: 'idle' | 'checking' | 'available' | 'latest' | 'error';
        result?: UpdateInfo;
        message?: string;
    }>({ kind: 'idle' });

    useEffect(() => {
        import('@tauri-apps/api/app')
            .then(({ getVersion }) => getVersion())
            .then((v) => setVersion(v))
            .catch(() => {});
        // System info (best effort from navigator)
        try {
            const ua = navigator.userAgent;
            const platform = {
                windows: 'Windows', macos: 'macOS', linux: 'Linux', unknown: '未知系統',
            }[getPlatform()];
            const arch = /x64|arm64|aarch64|x86_64/.exec(ua)?.[0] || '';
            setSystemInfo(`${platform}${arch ? ' · ' + arch : ''}`);
        } catch {
            /* swallow */
        }
    }, []);

    const handleCheckUpdate = async () => {
        promptUpdate();
        setUpdateState({ kind: 'checking' });
        try {
            const { updateService } = await import('../../services/updateService');
            const result = await updateService.checkForUpdates();
            if (result.available) {
                setUpdateState({
                    kind: 'available',
                    result,
                });
                promptUpdate(result);
            } else {
                setUpdateState({ kind: 'latest' });
            }
        } catch (err) {
            setUpdateState({
                kind: 'error',
                message: err instanceof Error ? err.message : String(err),
            });
        }
    };

    const handleOpenFolder = async () => {
        try {
            const { invoke } = await import('@tauri-apps/api/core');
            const appDir = await invoke<string>('get_app_data_dir');
            const { revealItemInDir } = await import('@tauri-apps/plugin-opener');
            await revealItemInDir(appDir);
        } catch (err) {
            console.warn('[PAbout] open folder failed:', err);
            toastService.error('無法顯示應用程式資料夾', String(err));
        }
    };

    const handleOpenGitHub = async (url = REPOSITORY_URL) => {
        try {
            const { openUrl } = await import('@tauri-apps/plugin-opener');
            await openUrl(url);
        } catch (err) {
            console.warn('[PAbout] open github failed:', err);
            toastService.error('無法開啟 GitHub', url);
        }
    };

    const handleOpenDevTools = async () => {
        try {
            const { invoke } = await import('@tauri-apps/api/core');
            await invoke('open_devtools');
        } catch (err) {
            toastService.error('無法開啟開發者工具', String(err));
        }
    };

    const handleResetSetup = async () => {
        const { confirmService } = await import(
            '../../services/confirmService'
        );
        const ok = await confirmService.ask({
            title: '下次啟動時重新執行設定精靈？',
            message:
                '下次開啟 ClassNoteAI 時會重新檢查環境並下載缺少的模型。已下載的模型會保留，程式不會自動關閉。',
            confirmLabel: '下次啟動時重新設定',
            variant: 'danger',
        });
        if (!ok) return;
        try {
            const { setupService } = await import(
                '../../services/setupService'
            );
            await setupService.resetStatus();
            const { toastService } = await import(
                '../../services/toastService'
            );
            toastService.show({
                message: '下次啟動時會開啟設定精靈',
                detail: '完成目前的工作後，請關閉並重新開啟 ClassNoteAI。',
                type: 'success',
                durationMs: 0,
            });
        } catch (err) {
            console.warn('[PAbout] resetStatus failed:', err);
            const { toastService } = await import(
                '../../services/toastService'
            );
            toastService.show({
                message: '重置失敗',
                detail: (err as Error)?.message || '未知錯誤',
                type: 'error',
            });
        }
    };

    return (
        <div>
            <PHeader title="關於與更新" />

            {/* Hero update card — 對應 prototype L2934 */}
            <div className={s.aboutHero}>
                <div className={s.aboutHeroBadge}>C</div>
                <div className={s.aboutHeroBody}>
                    <h2 className={s.aboutHeroTitle}>ClassNote AI</h2>
                    <div className={s.aboutHeroVersion}>
                        v{version} · build {new Date().toISOString().slice(0, 10)} ·
                        Tauri 2
                    </div>
                    <div className={s.aboutHeroSystem}>{systemInfo}</div>
                </div>
                <button
                    type="button"
                    onClick={handleCheckUpdate}
                    disabled={updateState.kind === 'checking'}
                    className={s.aboutHeroBtn}
                >
                    {updateState.kind === 'checking' ? '檢查中…' : '檢查更新'}
                </button>
            </div>

            {/* Update status banner — only render when we have a result */}
            {updateState.kind === 'available' && updateState.result && (
                <div className={s.aboutUpdateBanner}>
                    <span className={s.aboutUpdateBannerIcon}>✦</span>
                    <span className={s.aboutUpdateBannerLabel}>
                        NEW v{updateState.result.version}
                    </span>
                    <span>有新版本可下載</span>
                    <div className={s.aboutUpdateBannerSpacer} />
                    <PBtn primary onClick={() => promptUpdate(updateState.result)}>安裝更新</PBtn>
                    <PBtn onClick={() => handleOpenGitHub(updateDownloadUrl(updateState.result?.version))}>
                        前往下載頁
                    </PBtn>
                </div>
            )}
            {updateState.kind === 'latest' && (
                <div className={s.aboutUpdateBanner}>
                    <span className={s.aboutUpdateBannerIcon}>✓</span>
                    <span className={s.aboutUpdateBannerLabel}>UP TO DATE</span>
                    <span>已是最新版本</span>
                </div>
            )}
            {updateState.kind === 'error' && (
                <div
                    className={s.aboutUpdateBanner}
                    style={{
                        borderColor: 'var(--h18-hot)',
                        background: 'var(--h18-hot-bg)',
                    }}
                >
                    <span className={s.aboutUpdateBannerIcon}>⚠</span>
                    <span style={{ color: 'var(--h18-hot)' }}>
                        檢查失敗：{updateState.message}
                    </span>
                </div>
            )}

            <PHead>更新</PHead>
            <PRow
                label="啟動時檢查更新"
                hint="關閉後仍可使用上方的「檢查更新」。"
                right={
                    <PToggle
                        label="啟動時檢查更新"
                        on={updates?.autoCheck !== false}
                        onChange={(autoCheck) => setPreferences({ autoCheck })}
                    />
                }
            />
            <PRow
                label="啟動時自動安裝"
                hint="開啟程式後若尚未操作，會倒數 10 秒再安裝並重新啟動。可選擇稍後再說。"
                right={
                    <PToggle
                        label="啟動時自動安裝"
                        disabled={updates?.autoCheck === false}
                        on={autoInstallEnabled(updates)}
                        onChange={(autoInstall) => setPreferences({ autoInstall, autoDownload: autoInstall })}
                    />
                }
            />
            <PRow
                label="更新通道"
                hint="Beta 包含測試版，Alpha 另含早期測試版。切換後下次「檢查更新」會用新通道。"
                right={
                    <PSelect
                        value={updates?.channel || 'stable'}
                        options={['stable', 'beta', 'alpha']}
                        onChange={(v) => {
                            setUpdateState({ kind: 'idle' });
                            void update({
                                updates: {
                                    ...(updates || {}),
                                    channel: v as 'stable' | 'beta' | 'alpha',
                                },
                            });
                        }}
                    />
                }
            />
            <PHead>診斷</PHead>
            <PRow
                label="應用程式資料夾"
                hint="包含錄音、PDF、搜尋索引與設定檔。"
                right={<PBtn onClick={handleOpenFolder}>顯示位置</PBtn>}
            />
            <PRow
                label="DevTools"
                hint="開啟開發者工具以協助排查問題。"
                right={<PBtn onClick={handleOpenDevTools}>開啟</PBtn>}
            />
            <PRow
                label="重新執行設定精靈"
                hint="再次檢查系統環境，並下載缺少的模型。"
                right={
                    <PBtn danger onClick={handleResetSetup}>
                        重置
                    </PBtn>
                }
            />

            <PHead>連結</PHead>
            <PRow
                label="GitHub"
                hint="原始碼、問題回報與版本說明"
                right={<PBtn onClick={() => handleOpenGitHub()}>前往</PBtn>}
            />
            <PRow
                label="使用者指南"
                hint="在 GitHub 閱讀安裝步驟與使用說明"
                right={
                    <PBtn onClick={() => handleOpenGitHub(`${REPOSITORY_URL}#readme`)}>
                        開啟說明
                    </PBtn>
                }
            />
        </div>
    );
}
