/**
 * canvasCacheService · v0.7.x
 *
 * Stale-while-revalidate cache for Canvas LMS feeds (announcements + calendar).
 * 本機 localStorage，不上雲。
 *
 * 行為：
 *  1. 元件 mount 時 `loadCanvasCache(key)` 同步拿 cached data，先 render。
 *  2. 隨後背景跑 fetcher；成功就寫回 cache + 廣播事件。
 *  3. Throttle：同一 key 60 秒內只能再 fetch 一次（避免使用者狂切頁面狂打）。
 *  4. TTL：30 分鐘背景排程也用得到（看調用方用不用）；UI 強制 view-time
 *     refresh 不看 TTL，但會看 throttle。
 *
 * Cache shape (JSON in localStorage)：
 *   {
 *     data: T,
 *     fetched_at: ISO 8601,
 *     ok: boolean,        // 上次 fetch 成功 = true / 失敗 = false
 *     error?: string      // 失敗訊息
 *   }
 */

import { useEffect, useRef, useState } from 'react';

// cp75.4: per-user-scoped cache key. Was a global bucket — user A's
// Canvas announcements / calendar events were visible to user B for the
// first second after login (until the background re-fetch under user B's
// RSS URL overwrote it). Now `<PREFIX><userId>:<key>` so each account
// has its own cache silo.
const PREFIX = 'classnote-canvas-cache:';
const EVT = 'classnote-canvas-cache-changed';
const MIN_REFETCH_INTERVAL_MS = 60 * 1000; // 60s throttle
const STALE_TTL_MS = 30 * 60 * 1000; // 30min — anything older is "stale"

import { authService } from './authService';

interface CacheRecord<T> {
    data: T;
    /** ISO 8601 — 寫入 cache 的時間（= 上次成功 fetch 時間） */
    fetched_at: string;
    ok: boolean;
    error?: string;
}

function key(k: string): string {
    const userId = authService.getUserIdSegment();
    return `${PREFIX}${userId}:${k}`;
}

function dispatchChange(k: string) {
    window.dispatchEvent(
        new CustomEvent(EVT, { detail: { key: k } }),
    );
}

/* ════════════════════ sync helpers ════════════════════ */

export function loadCanvasCache<T>(k: string): CacheRecord<T> | null {
    try {
        const raw = localStorage.getItem(key(k));
        if (!raw) return null;
        const parsed = JSON.parse(raw) as CacheRecord<T>;
        return parsed;
    } catch {
        return null;
    }
}

export function saveCanvasCache<T>(k: string, data: T): void {
    try {
        const rec: CacheRecord<T> = {
            data,
            fetched_at: new Date().toISOString(),
            ok: true,
        };
        localStorage.setItem(key(k), JSON.stringify(rec));
        dispatchChange(k);
    } catch (err) {
        console.warn('[canvasCacheService] save failed:', err);
    }
}

export function saveCanvasCacheError(k: string, message: string): void {
    try {
        // Preserve prior data; just mark fetch failed
        const prev = loadCanvasCache(k);
        const rec: CacheRecord<unknown> = {
            data: prev?.data ?? null,
            fetched_at: prev?.fetched_at ?? new Date().toISOString(),
            ok: false,
            error: message,
        };
        localStorage.setItem(key(k), JSON.stringify(rec));
        dispatchChange(k);
    } catch {
        /* swallow */
    }
}

export function clearCanvasCache(k: string): void {
    try {
        lastFetchAt.delete(key(k));
        localStorage.removeItem(key(k));
        dispatchChange(k);
    } catch {
        /* swallow */
    }
}

export function isCacheStale(rec: CacheRecord<unknown> | null, ttlMs = STALE_TTL_MS): boolean {
    if (!rec) return true;
    const age = Date.now() - new Date(rec.fetched_at).getTime();
    return age > ttlMs;
}

export function subscribeCanvasCache(
    k: string,
    cb: () => void,
): () => void {
    const onChange = (e: Event) => {
        const detail = (e as CustomEvent<{ key: string }>).detail;
        if (!detail || detail.key === k) cb();
    };
    window.addEventListener(EVT, onChange);
    return () => window.removeEventListener(EVT, onChange);
}

/* ════════════════════ throttle ════════════════════ */

const lastFetchAt: Map<string, number> = new Map();

function withinThrottle(k: string): boolean {
    const last = lastFetchAt.get(key(k)) ?? 0;
    return Date.now() - last < MIN_REFETCH_INTERVAL_MS;
}

function markFetched(k: string) {
    lastFetchAt.set(key(k), Date.now());
}

/* ════════════════════ React hook ════════════════════ */

export interface CanvasFeedState<T> {
    /** 上次成功 fetch 拿到的資料；尚未拿過為 null。 */
    data: T | null;
    /** ISO 8601 of last successful fetch；無資料時 null。 */
    fetchedAt: string | null;
    /** 目前是否在 fetch 中（背景 revalidate）。 */
    isFetching: boolean;
    /** 上次 fetch 是否失敗（即使有 cached data，網路斷掉的話也標記 true）。 */
    error: string | null;
    /** 手動觸發再次 fetch（無視 throttle）。 */
    refresh: () => Promise<void>;
}

/**
 * SWR-style hook：cache 立刻給、背景拉新的。
 *
 *   - mount 時讀 cache 同步 hydrate state
 *   - 跑一次 fetcher（除非 60s throttle 內剛跑過）
 *   - fetcher 完成寫 cache + 廣播
 *   - 跨元件同步：訂閱 EVT，cache 一變所有 subscriber 都 reload
 *
 * 提供 disabled flag 讓沒設 URL 的 case 直接 short-circuit。
 */
export function useCanvasFeed<T>(
    cacheKey: string,
    fetcher: () => Promise<T>,
    opts: { disabled?: boolean; source?: string } = {},
): CanvasFeedState<T> {
    const { disabled = false, source } = opts;
    const owner = key(cacheKey);
    const request = useRef(0);
    const previous = useRef({ owner, source });
    const readCache = (): Omit<CanvasFeedState<T>, 'refresh'> & { owner: string } => {
        const cur = disabled ? null : loadCanvasCache<T>(cacheKey);
        return {
            owner,
            data: cur?.data ?? null,
            fetchedAt: cur?.fetched_at ?? null,
            isFetching: false,
            error: cur?.ok === false ? (cur.error ?? null) : null,
        };
    };
    const [state, setState] = useState(readCache);

    const fetcherRef = useRef(fetcher);
    fetcherRef.current = fetcher;

    const runFetch = async (force: boolean) => {
        if (disabled || key(cacheKey) !== owner) return;
        if (!force && withinThrottle(cacheKey)) return;
        const id = ++request.current;
        setState((s) => ({ ...s, isFetching: true, error: null }));
        try {
            const data = await fetcherRef.current();
            if (id !== request.current || key(cacheKey) !== owner) return;
            markFetched(cacheKey);
            saveCanvasCache(cacheKey, data);
            setState({
                owner,
                data,
                fetchedAt: new Date().toISOString(),
                isFetching: false,
                error: null,
            });
        } catch (err) {
            if (id !== request.current || key(cacheKey) !== owner) return;
            markFetched(cacheKey);
            const message = (err as Error)?.message || String(err);
            saveCanvasCacheError(cacheKey, message);
            setState((s) => ({
                ...s,
                isFetching: false,
                error: message,
            }));
            console.warn('[useCanvasFeed]', cacheKey, 'fetch failed:', err);
        }
    };

    // Switching accounts, courses or subscriptions must not display a prior
    // response, including requests that complete after the switch.
    useEffect(() => {
        if (previous.current.owner === owner && previous.current.source !== source) {
            clearCanvasCache(cacheKey);
        }
        previous.current = { owner, source };
        setState(readCache());
        if (disabled) return;
        const unsubscribe = subscribeCanvasCache(cacheKey, () => {
            if (key(cacheKey) === owner) setState(readCache());
        });
        void runFetch(false);
        return () => {
            request.current++;
            unsubscribe();
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [owner, source, disabled]);

    return {
        ...(state.owner === owner && !disabled ? state : readCache()),
        refresh: () => runFetch(true),
    };
}
