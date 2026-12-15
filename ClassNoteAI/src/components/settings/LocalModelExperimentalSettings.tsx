import { useEffect, useState } from 'react';
import { FlaskConical, Zap, Terminal } from 'lucide-react';
import { invoke } from '@tauri-apps/api/core';
import { storageService } from '../../services/storageService';

type Speed = 'fast' | 'standard';

export default function LocalModelExperimentalSettings() {
    const [speed, setSpeed] = useState<Speed>('fast');
    const [loaded, setLoaded] = useState(false);
    const [savedAt, setSavedAt] = useState<number | null>(null);
    // v0.6.0-alpha.2: opt-in remote debug port. Read straight from a
    // Rust-managed TOML flag (not AppSettings) because the flag is
    // consumed by main() *before* Tauri/SQLite come up — the UI
    // here just reflects + toggles it. Restart required to take
    // effect: we render a "待重啟" badge after toggling.
    const [cdpOn, setCdpOn] = useState<boolean>(false);
    const [cdpChangedAt, setCdpChangedAt] = useState<number | null>(null);

    useEffect(() => {
        (async () => {
            try {
                const s = await storageService.getAppSettings();
                const exp = s?.experimental;
                if (exp?.importSpeed) setSpeed(exp.importSpeed);
                try {
                    const cdp = await invoke<boolean>('get_remote_debug_enabled');
                    setCdpOn(cdp);
                } catch {
                    /* older binary without the command — default off */
                }
            } finally {
                setLoaded(true);
            }
        })();
    }, []);

    const save = async (patch: { importSpeed: Speed }) => {
        try {
            const existing = await storageService.getAppSettings();
            if (!existing) return;
            await storageService.saveAppSettings({
                ...existing,
                experimental: { ...(existing.experimental ?? {}), ...patch },
            });
            setSavedAt(Date.now());
        } catch (err) {
            console.error('[LocalModelExperimental] save failed:', err);
        }
    };

    if (!loaded) return null;

    return (
        <div className="rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-slate-900/50 p-4">
            <div className="flex items-center gap-2 mb-3">
                <FlaskConical className="w-4 h-4 text-gray-500" />
                <span className="text-sm font-medium text-gray-700 dark:text-gray-300">
                    實驗性功能
                </span>
                {savedAt && Date.now() - savedAt < 2000 && (
                    <span className="text-[10px] text-green-600 dark:text-green-400">已保存</span>
                )}
            </div>

            <div className="space-y-4">
                {/* Import speed default */}
                <div>
                    <label className="flex items-center gap-2 text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">
                        <Zap className="w-4 h-4 text-amber-500" />
                        匯入轉錄速度預設
                    </label>
                    <p className="text-[11px] text-gray-500 dark:text-gray-400 mb-2">
                        快速 = base 模型（約 5-10 分鐘/小時影片）。
                        標準 = 主設定的 Whisper 模型（通常較慢但精度高）。
                    </p>
                    <div className="flex gap-2">
                        {(['fast', 'standard'] as Speed[]).map((v) => (
                            <button
                                key={v}
                                onClick={() => {
                                    setSpeed(v);
                                    void save({ importSpeed: v });
                                }}
                                className={`text-xs px-3 py-1.5 rounded-md border transition-colors ${
                                    speed === v
                                        ? 'border-indigo-300 bg-indigo-50 text-indigo-700 dark:border-indigo-700 dark:bg-indigo-900/30 dark:text-indigo-300'
                                        : 'border-gray-200 dark:border-gray-700 text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-slate-800/50'
                                }`}
                            >
                                {v === 'fast' ? '快速 (base)' : '標準'}
                            </button>
                        ))}
                    </div>
                </div>

                {/* Remote debug port — developer / agent mode */}
                <div className="pt-3 border-t border-gray-200 dark:border-gray-700">
                    <label className="flex items-start gap-2 text-sm">
                        <input
                            type="checkbox"
                            checked={cdpOn}
                            onChange={async (e) => {
                                const next = e.target.checked;
                                setCdpOn(next);
                                try {
                                    await invoke('set_remote_debug_enabled', { enabled: next });
                                    setCdpChangedAt(Date.now());
                                } catch (err) {
                                    console.error('[DevFlags] save failed:', err);
                                    setCdpOn(!next); // revert
                                }
                            }}
                            className="mt-1 accent-indigo-500"
                        />
                        <span>
                            <span className="flex items-center gap-1.5 font-medium text-gray-700 dark:text-gray-300">
                                <Terminal className="w-4 h-4 text-slate-500" />
                                開啟遠端除錯 / Agent port
                                {cdpChangedAt && Date.now() - cdpChangedAt < 10000 && (
                                    <span className="text-[10px] text-amber-600 dark:text-amber-400 ml-1">
                                        請重啟應用程式以生效
                                    </span>
                                )}
                            </span>
                            <span className="block text-[11px] text-gray-500 dark:text-gray-400 mt-0.5 leading-relaxed">
                                在 <code className="text-[10px]">127.0.0.1:9222</code> 開啟
                                Chrome DevTools Protocol，方便自動化測試腳本（
                                <code className="text-[10px]">scripts/cdp.cjs</code>、Playwright、
                                AI Agent 等）連進來操作應用程式。
                                <span className="text-amber-600 dark:text-amber-500">
                                    注意：
                                </span>
                                任何能連到 localhost 的程式都能讀寫你的資料，
                                正式使用時請關掉。
                                變更需下次啟動才生效。
                            </span>
                        </span>
                    </label>
                </div>
            </div>
        </div>
    );
}
