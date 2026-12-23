/**
 * Credential storage for LLM providers.
 *
 * Secrets live in the OS credential store (macOS Keychain, Windows
 * Credential Manager, Secret Service on Linux) through the Rust
 * `secure_store_*` commands — see `src-tauri/src/secrets.rs`. Nothing in
 * this module writes a secret to localStorage (issue #167, CodeQL
 * js/clear-text-storage-of-sensitive-data).
 *
 * The public API stays synchronous because ~40 call sites read keys
 * during render: an in-memory cache is filled once at boot
 * (`initKeyStore()`, awaited in main.tsx before the first render) and
 * every write goes cache-first, then to the credential store.
 *
 * Older builds kept the same entries in localStorage as plain text.
 * `initKeyStore()` moves them over on first launch — see
 * `migrateLegacy()` for the no-loss ordering.
 *
 * When the credential store cannot be used (no keyring on Linux, access
 * denied, locked keychain) we do NOT fall back to writing plain text:
 * new keys are kept in memory for this session only and the user is
 * told so.
 */

import { invoke } from '@tauri-apps/api/core';
import { authService } from '../authService';

// cp75.3 — multi-user-aware. Layout is `llm.<userId>.<providerId>.<field>`
// (was `llm.<providerId>.<field>` — single shared bucket leaked API keys
// across user accounts).
const PREFIX = 'llm.';

/** localStorage keys under `llm.` that were never keyStore entries. */
const NON_SECRET_PREFIXES = [
    'llm.usageTracker.',
    'llm.unofficialAcknowledged',
    'llm.defaultProvider',
];

/** Field names that held a credential in the pre-cp75.3 `llm.<provider>.<field>` layout. */
const PRE_USER_SCOPE_SECRET_FIELDS = new Set(['apiKey', 'pat', 'accessToken', 'refreshToken']);

/** How long boot waits for the credential store (an OS prompt may be open). */
const LOAD_TIMEOUT_MS = 20_000;

export interface KeyStore {
  get(providerId: string, field: string): string | null;
  set(providerId: string, field: string, value: string): void;
  clear(providerId: string, field: string): void;
  has(providerId: string, field: string): boolean;
}

export type KeyStoreStatus =
    /** `initKeyStore()` has not finished yet. */
    | 'pending'
    /** Secrets are read from / written to the OS credential store. */
    | 'secure'
    /** Credential store unusable — keys entered now last for this session only. */
    | 'unavailable';

function keyOf(providerId: string, field: string): string {
  const userId = authService.getUserIdSegment();
  return `${PREFIX}${userId}.${providerId}.${field}`;
}

/* ─── state ─────────────────────────────────────────────────────── */

/** Every secret known this session, by full storage key. */
const cache = new Map<string, string>();
/** Keys cleared this session — hides a legacy plaintext copy we failed to delete. */
const cleared = new Set<string>();
let status: KeyStoreStatus = 'pending';
/** Keys whose latest value has not (yet) reached the credential store. */
const unsaved = new Set<string>();
/** Serialises credential-store writes so they land in call order. */
let writeChain: Promise<void> = Promise.resolve();

export function getKeyStoreStatus(): KeyStoreStatus {
    return status;
}

/** Name of the OS credential store, for user-facing messages. */
export function credentialStoreName(): string {
    const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
    if (/Mac/i.test(ua)) return '系統鑰匙圈';
    if (/Windows/i.test(ua)) return 'Windows 認證管理員';
    return '系統憑證庫';
}

/* ─── user notices (throttled) ──────────────────────────────────── */

let lastWarnAt = 0;
const WARN_COOLDOWN_MS = 5_000;

function toast(kind: 'info' | 'warning', title: string, detail: string): void {
    void import('../toastService').then(({ toastService }) => {
        toastService[kind](title, detail);
    }).catch(() => {/* toast not available — best effort */});
}

function warnNotPersisted(): void {
    const now = Date.now();
    if (now - lastWarnAt < WARN_COOLDOWN_MS) return;
    lastWarnAt = now;
    toast(
        'warning',
        `無法存入${credentialStoreName()}`,
        '這次輸入的金鑰只保留到關閉 App，下次啟動需重新輸入。',
    );
}

/* ─── legacy plaintext (read / delete only — never written) ─────── */

function legacyRead(k: string): string | null {
    if (cleared.has(k)) return null;
    try {
        return localStorage.getItem(k);
    } catch {
        return null;
    }
}

function legacyRemove(k: string): boolean {
    try {
        localStorage.removeItem(k);
        return true;
    } catch (err) {
        console.warn('[keyStore] could not delete legacy plaintext entry', err);
        return false;
    }
}

/**
 * Was this localStorage key written by an older keyStore? Matches
 * `llm.<userId>.<providerId>.<field>` (userId may contain dots) and the
 * pre-cp75.3 `llm.<providerId>.<secretField>`; skips the handful of
 * non-secret preferences that share the `llm.` prefix.
 */
export function isLegacyKeyStoreKey(k: string): boolean {
    if (!k.startsWith(PREFIX)) return false;
    if (NON_SECRET_PREFIXES.some((p) => k.startsWith(p))) return false;
    const parts = k.slice(PREFIX.length).split('.');
    if (parts.some((p) => p.length === 0)) return false;
    if (parts.length >= 3) return true;
    return parts.length === 2 && PRE_USER_SCOPE_SECRET_FIELDS.has(parts[1]);
}

function listLegacyKeys(): string[] {
    const keys: string[] = [];
    try {
        const len = (localStorage as Storage).length;
        if (typeof len !== 'number') return keys;
        for (let i = 0; i < len; i++) {
            const k = (localStorage as Storage).key(i);
            if (typeof k === 'string' && isLegacyKeyStoreKey(k)) keys.push(k);
        }
    } catch {
        /* storage not enumerable (test mocks) — nothing to migrate */
    }
    return keys;
}

/* ─── credential-store writes ───────────────────────────────────── */

function enqueue(op: () => Promise<unknown>, onError: (err: unknown) => void): Promise<void> {
    writeChain = writeChain.then(op).then(
        () => undefined,
        (err) => {
            // Never log the payload — only the store's own error text.
            console.warn('[keyStore] credential store write failed:', String(err));
            onError(err);
        },
    );
    return writeChain;
}

/** Resolves true once the value is confirmed in the credential store. */
async function persistPut(k: string, value: string): Promise<boolean> {
    unsaved.add(k);
    let stored = false;
    await enqueue(
        async () => {
            await invoke('secure_store_put', { entries: { [k]: value } });
            stored = true;
            if (cache.get(k) === value) unsaved.delete(k);
            // Safely stored — a leftover plaintext copy is now redundant.
            legacyRemove(k);
        },
        warnNotPersisted,
    );
    return stored;
}

function persistRemove(keys: string[]): Promise<void> {
    return enqueue(
        () => invoke('secure_store_remove', { keys }),
        () => {
            toast(
                'warning',
                `無法從${credentialStoreName()}刪除金鑰`,
                '請重新啟動 App 後再清除一次。',
            );
        },
    );
}

/* ─── low-level API (full storage key) ──────────────────────────── */

/**
 * Secrets addressed by their full storage key. LLM providers go through
 * `keyStore` below; this is for other credentials that need the same
 * protection (e.g. the Google Translation API key in app settings).
 */
export const secretStore = {
    get(k: string): string | null {
        return cache.get(k) ?? legacyRead(k);
    },
    has(k: string): boolean {
        return secretStore.get(k) !== null;
    },
    set(k: string, value: string): void {
        void secretStore.setDurably(k, value);
    },
    /**
     * Like `set`, but resolves to whether the credential store confirmed
     * the write. Callers that hold another copy of the secret (a legacy
     * plaintext location) must only delete it after `true`.
     */
    setDurably(k: string, value: string): Promise<boolean> {
        cleared.delete(k);
        cache.set(k, value);
        return persistPut(k, value);
    },
    clear(k: string): void {
        cache.delete(k);
        legacyRemove(k);
        // Reflect intent even when the plaintext delete failed.
        cleared.add(k);
        void persistRemove([k]);
    },
};

class SecureKeyStore implements KeyStore {
  get(providerId: string, field: string): string | null {
    return secretStore.get(keyOf(providerId, field));
  }
  set(providerId: string, field: string, value: string): void {
    secretStore.set(keyOf(providerId, field), value);
  }
  clear(providerId: string, field: string): void {
    secretStore.clear(keyOf(providerId, field));
  }
  has(providerId: string, field: string): boolean {
    return secretStore.has(keyOf(providerId, field));
  }
}

export const keyStore: KeyStore = new SecureKeyStore();

/* ─── boot: load + migrate ──────────────────────────────────────── */

export interface KeyStoreInitResult {
    status: KeyStoreStatus;
    /** Legacy plaintext entries moved into the credential store this launch. */
    migrated: number;
}

/**
 * Move legacy plaintext entries into the credential store.
 *
 * Ordering is what makes this loss-free:
 *   1. read every legacy value (localStorage untouched);
 *   2. one `secure_store_put` — the Rust side writes, reads back and
 *      compares before returning Ok;
 *   3. only then delete the plaintext copies.
 * A failure or crash before step 3 leaves localStorage intact and the
 * next launch simply runs the migration again (re-putting identical
 * values is a no-op).
 */
async function migrateLegacy(): Promise<number> {
    const entries: Record<string, string> = {};
    for (const k of listLegacyKeys()) {
        if (cleared.has(k)) continue;
        const v = legacyRead(k);
        if (v !== null) entries[k] = v;
    }
    const keys = Object.keys(entries);
    if (keys.length === 0) return 0;

    // A legacy value is the most recent thing an old build wrote (this
    // build never leaves one behind), so it wins over the vault copy.
    await invoke('secure_store_put', { entries });
    for (const k of keys) {
        if (!cache.has(k)) cache.set(k, entries[k]);
        legacyRemove(k);
    }
    return keys.length;
}

function adoptVault(vault: Record<string, string> | null | undefined): void {
    for (const [k, v] of Object.entries(vault ?? {})) {
        // Keys set or cleared while the load was in flight win.
        if (typeof v === 'string' && !cache.has(k) && !cleared.has(k)) cache.set(k, v);
    }
}

async function loadAndMigrate(load: Promise<Record<string, string> | null>): Promise<number> {
    adoptVault(await load);
    const migrated = await migrateLegacy();
    status = 'secure';
    void watchOtherWindows();
    return migrated;
}

/**
 * Each window (main, AI tutor pop-outs) has its own cache. The Rust side
 * announces every change; windows other than the author re-read.
 */
async function watchOtherWindows(): Promise<void> {
    try {
        const [{ listen }, { getCurrentWindow }] = await Promise.all([
            import('@tauri-apps/api/event'),
            import('@tauri-apps/api/window'),
        ]);
        const self = getCurrentWindow().label;
        await listen<string>('secure-store-changed', (event) => {
            if (event.payload !== self) void refreshFromVault();
        });
    } catch (err) {
        console.warn('[keyStore] cross-window sync unavailable:', String(err));
    }
}

async function refreshFromVault(): Promise<void> {
    try {
        await writeChain;
        const vault = (await invoke<Record<string, string> | null>('secure_store_load')) ?? {};
        for (const k of [...cache.keys()]) {
            if (!(k in vault) && !unsaved.has(k)) cache.delete(k);
        }
        for (const [k, v] of Object.entries(vault)) {
            if (typeof v !== 'string' || unsaved.has(k)) continue;
            cleared.delete(k);
            cache.set(k, v);
        }
    } catch (err) {
        console.warn('[keyStore] refresh from credential store failed:', String(err));
    }
}

let initPromise: Promise<KeyStoreInitResult> | null = null;

/**
 * Fill the cache from the OS credential store and migrate legacy
 * plaintext keys. Call once, before the first render. Never rejects.
 */
export function initKeyStore(): Promise<KeyStoreInitResult> {
    initPromise ??= runInit();
    return initPromise;
}

async function runInit(): Promise<KeyStoreInitResult> {
    const hadLegacy = listLegacyKeys().length > 0;
    const work = loadAndMigrate(invoke<Record<string, string> | null>('secure_store_load'));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), LOAD_TIMEOUT_MS);
    });

    try {
        const outcome = await Promise.race([work, timeout]);
        if (outcome === 'timeout') {
            // An OS permission prompt is probably still open. Let the app
            // start; if the user answers later the keys appear then.
            work.then(
                (n) => { if (n > 0) announceMigrated(); },
                (err) => console.warn('[keyStore] credential store unavailable:', String(err)),
            );
            throw new Error('timed out waiting for the credential store');
        }
        if (outcome > 0) announceMigrated();
        return { status, migrated: outcome };
    } catch (err) {
        console.warn('[keyStore] credential store unavailable:', String(err));
        if (status !== 'secure') status = 'unavailable';
        if (hadLegacy) {
            // Existing keys keep working (read from the old location), but
            // the user must know they are still unprotected.
            toast(
                'warning',
                `${credentialStoreName()}無法使用`,
                '已存的金鑰暫時維持原本未加密的存放方式；下次啟動會再試一次。',
            );
        }
        return { status, migrated: 0 };
    } finally {
        if (timer) clearTimeout(timer);
    }
}

function announceMigrated(): void {
    toast('info', `金鑰已移到${credentialStoreName()}`, '不需重新輸入。');
}

/* ─── logout sweep ──────────────────────────────────────────────── */

/**
 * Wipe every key/secret the CURRENTLY-LOGGED-IN user stored across all
 * providers + fields.
 *
 * Used by the logout flow (Phase 7 R-1) — switching user must not leave
 * the previous user's API keys readable. Scoped by the userId segment
 * (cp75.7) so user A's logout does not wipe user B's keys.
 */
export async function clearAll(): Promise<void> {
    const userId = authService.getUserIdSegment();
    const userPrefix = `${PREFIX}${userId}.`;
    // Usernames can contain dots. Only provider.field follows this user's
    // prefix, so signing out "alex" must not wipe "alex.lee" as well.
    const belongsToUser = (key: string) => {
        if (!key.startsWith(userPrefix)) return false;
        const suffix = key.slice(userPrefix.length);
        // The local connection and Azure endpoint are preferences, not tokens.
        return suffix !== 'local-openai.connection' && suffix !== 'azure.endpoint'
            && /^[^.]+\.[^.]+$/.test(suffix);
    };

    const targets = new Set<string>();
    for (const k of cache.keys()) {
        if (belongsToUser(k)) targets.add(k);
    }
    // Plaintext copies that were never migrated (credential store unavailable).
    for (const k of listLegacyKeys()) {
        if (belongsToUser(k)) targets.add(k);
    }
    if (targets.size === 0) return;

    for (const k of targets) {
        cache.delete(k);
        legacyRemove(k);
        cleared.add(k);
    }
    await persistRemove([...targets]);
}

/* ─── test support ──────────────────────────────────────────────── */

function resetForTests(): void {
    cache.clear();
    cleared.clear();
    unsaved.clear();
    status = 'pending';
    initPromise = null;
    writeChain = Promise.resolve();
    lastWarnAt = 0;
}

/** Resolves once every queued credential-store write has settled. */
export function __flushKeyStoreWrites(): Promise<void> {
    return writeChain;
}

// src/test/setup.ts exposes its per-test reset registry on globalThis so
// this in-memory cache does not leak between tests. Absent in the app.
(globalThis as { __CNAI_TEST_RESETS__?: Set<() => void> }).__CNAI_TEST_RESETS__?.add(resetForTests);
