/**
 * useAppSettings · v0.7.0 H18 wiring audit
 *
 * 共用 hook：load + update AppSettings via storageService。給 ProfilePanes
 * 各個 sub-pane 讀寫設定（取代 local state stub）。
 *
 * 寫入時：
 *  1. 持久化到 storageService.saveAppSettings
 *  2. dispatch `classnote-settings-changed` event 讓其它監聽者刷新
 *
 * 讀取時：listen `classnote-settings-changed` 重 load。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { storageService } from '../../services/storageService';
import { toastService } from '../../services/toastService';
import type { AppSettings } from '../../types';

const isGroup = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

/** Like `{ ...stored, ...patch }`, but keeps the stored values inside each group. */
function mergeIntoStored(stored: AppSettings, patch: Partial<AppSettings>): AppSettings {
    const current = stored as unknown as Record<string, unknown>;
    const merged = Object.entries(patch).map(([key, value]) => [
        key, isGroup(value) && isGroup(current[key]) ? { ...current[key], ...value } : value,
    ]);
    return { ...stored, ...Object.fromEntries(merged) };
}

export function useAppSettings() {
    const [settings, setSettings] = useState<AppSettings | null>(null);
    const [loading, setLoading] = useState(true);

    // cp75.9 — keep a sync mirror of the latest settings in a ref so
    // `update()` can build its merge baseline from the LATEST value, not
    // a stale closure snapshot. The state-based version had a race:
    //
    //   1. user fills Calendar URL → update({integrations:{canvas:{calendar_rss:URL}}})
    //      → save A → dispatch settings-changed → reload starts (async)
    //   2. user toggles a layout → update({appearance:{layout:'B'}})
    //      → callback closure still has the PRE-A `settings` because the
    //        reload in (1) hasn't resolved → save B with NO calendar URL
    //   3. URL silently disappears.
    //
    // Persisting through a ref is the cheapest fix that doesn't require
    // restructuring callers — they all do `update({ ...integrations,
    // canvas: { ...canvas, calendar_rss: v } })` which assumes the
    // captured `integrations` is fresh, but the merge inside `update`
    // now uses the ref'd latest as the floor.
    const settingsRef = useRef<AppSettings | null>(null);
    settingsRef.current = settings;

    const reload = useCallback(async () => {
        try {
            // Setup runs before login. A new profile can have no settings
            // row yet, but its first change must still be persisted.
            const s: AppSettings = (await storageService.getAppSettings()) ?? {
                server: { url: 'http://localhost', port: 8080, enabled: false },
                audio: { sample_rate: 16000, chunk_duration: 2 },
                subtitle: {
                    font_size: 18, font_color: '#FFFFFF', background_opacity: 0.8,
                    position: 'bottom', display_mode: 'both',
                },
                theme: 'light',
            };
            setSettings(s);
            settingsRef.current = s;
        } catch (err) {
            console.warn('[useAppSettings] load failed:', err);
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        reload();
        const onChange = () => reload();
        window.addEventListener('classnote-settings-changed', onChange);
        return () =>
            window.removeEventListener('classnote-settings-changed', onChange);
    }, [reload]);

    const update = useCallback(async (patch: Partial<AppSettings>) => {
        // cp75.9: use ref'd latest, not the closure-captured `settings`.
        // `reload` never changes → callback identity is stable so
        // subscribers don't re-render needlessly.
        let baseline = settingsRef.current;
        let next: AppSettings;
        if (baseline) {
            next = { ...baseline, ...patch };
        } else {
            // Changed before the first load has finished. The caller built the
            // patch without the stored values, so keep those next to it.
            await reload();
            baseline = settingsRef.current;
            if (!baseline) {
                toastService.error('設定未儲存', '請重試。');
                return;
            }
            next = mergeIntoStored(baseline, patch);
        }
        setSettings(next);
        settingsRef.current = next;
        try {
            await storageService.saveAppSettings(next);
            window.dispatchEvent(new CustomEvent('classnote-settings-changed'));
        } catch (err) {
            if (settingsRef.current === next) {
                settingsRef.current = baseline;
                setSettings(baseline);
            }
            // Every failed save must be visible — the screen has just been
            // rolled back, and e.g. a credential-store + database outage
            // rejects the whole settings row, not only translation fields.
            toastService.error(patch.translation ? '翻譯設定未儲存' : '設定未儲存',
                // The native side explains a locked keychain itself.
                typeof err === 'string' && err.includes('Canvas') ? err : '請重試。');
            console.warn('[useAppSettings] save failed:', err);
        }
    }, [reload]);

    return { settings, loading, update, reload };
}
