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
 * during render: an in-memory cache is filled in the background at boot
 * (`initKeyStore()` — the first paint never waits for it) and every
 * write goes cache-first, then to the credential store.
 *
 * The credential store is not contacted at all until there is something
 * in it: a user who never saved a key starts the app with zero keychain
 * calls (so no OS prompt can appear). A non-secret marker in
 * localStorage records that the store is in use. Launch relies on that
 * marker to decide whether to read the store, so it is written (and read
 * back) BEFORE anything goes into the store: if the marker cannot be
 * persisted, nothing is stored and no plaintext source is deleted.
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

/**
 * How long the background load may take before we tell the user the
 * credential store is not answering (an OS prompt may be open). The UI
 * is already on screen by then — nothing waits on this.
 */
const LOAD_TIMEOUT_MS = 20_000;

/** Non-secret flag: "this install has put something in the credential store". */
const IN_USE_MARKER = 'classnote-credential-store-in-use';

/** Fired on `window` when keys become available or change behind the UI's back. */
const PROVIDER_STATUS_EVT = 'classnote-provider-status-changed';

function storeInUse(): boolean {
    try {
        return localStorage.getItem(IN_USE_MARKER) === '1';
    } catch {
        return false;
    }
}

/**
 * Persist the marker and confirm it stuck. The next launch reads the
 * credential store only when it finds this marker (or legacy plaintext),
 * so a secret must never go into the store — and a plaintext source must
 * never be deleted — unless this returned true.
 */
function markStoreInUse(): boolean {
    try {
        localStorage.setItem(IN_USE_MARKER, '1');
    } catch {
        return false;
    }
    return storeInUse();
}

/**
 * The store is known to be empty: skip it next launch. Failing to remove
 * the marker only costs one needless (empty) read.
 */
function clearStoreInUse(): void {
    try {
        localStorage.removeItem(IN_USE_MARKER);
    } catch {
        /* harmless — see above */
    }
}

class MarkerNotPersisted extends Error {
    constructor() {
        super('could not record that the credential store is in use (localStorage write failed)');
    }
}

/* ─── logout sweeps that could not be completed yet ─────────────── */

/**
 * Users who logged out while we did not know what the credential store
 * holds for them (background load pending, or store not answering).
 * Their credentials are removed as soon as the store can be read — this
 * launch or a later one — and are never put into the cache meanwhile.
 *
 * A logout only covers what was stored BEFORE it. So each record also
 * lists the keys that user has saved again since (confirmed written to
 * the store, which replaced any pre-logout value): those are exempt from
 * the sweep, while everything else of that user still goes. Without the
 * list a restart — which empties the cache — could not tell a fresh key
 * from a stale one.
 *
 * Persisted as `{ [userId]: string[] }` — user ids and key names only,
 * no secrets. (The first version stored a plain array of user ids; that
 * is read as "no exemptions".)
 */
const PENDING_SWEEPS_KEY = 'classnote-credential-store-pending-logout';
const pendingSweeps = new Map<string, Set<string>>();

function loadPendingSweeps(): void {
    try {
        const raw = localStorage.getItem(PENDING_SWEEPS_KEY);
        const parsed: unknown = raw ? JSON.parse(raw) : null;
        if (Array.isArray(parsed)) {
            for (const id of parsed) {
                if (typeof id === 'string' && !pendingSweeps.has(id)) pendingSweeps.set(id, new Set());
            }
        } else if (parsed && typeof parsed === 'object') {
            for (const [id, keys] of Object.entries(parsed as Record<string, unknown>)) {
                if (pendingSweeps.has(id)) continue;
                const exempt = Array.isArray(keys) ? keys.filter((k): k is string => typeof k === 'string') : [];
                pendingSweeps.set(id, new Set(exempt));
            }
        }
    } catch {
        /* unreadable → nothing recorded */
    }
}

/** Returns false when the record could not be persisted (it still holds for this session). */
function savePendingSweeps(): boolean {
    try {
        if (pendingSweeps.size === 0) {
            localStorage.removeItem(PENDING_SWEEPS_KEY);
        } else {
            const record: Record<string, string[]> = {};
            for (const [id, exempt] of pendingSweeps) record[id] = [...exempt];
            localStorage.setItem(PENDING_SWEEPS_KEY, JSON.stringify(record));
        }
        return true;
    } catch {
        return false;
    }
}

/**
 * Is `key` a credential that a logout of `userId` must remove?
 * Usernames can contain dots: only `provider.field` may follow the user's
 * prefix, so signing out "alex" does not touch "alex.lee". The local
 * connection and Azure endpoint are preferences, not tokens.
 */
function isUserCredentialKey(userId: string, key: string): boolean {
    const userPrefix = `${PREFIX}${userId}.`;
    if (!key.startsWith(userPrefix)) return false;
    const suffix = key.slice(userPrefix.length);
    return suffix !== 'local-openai.connection' && suffix !== 'azure.endpoint'
        && /^[^.]+\.[^.]+$/.test(suffix);
}

/** Must a recorded logout remove `key` from the store? */
function isPendingSweepKey(key: string): boolean {
    for (const [userId, savedSince] of pendingSweeps) {
        if (isUserCredentialKey(userId, key) && !savedSince.has(key)) return true;
    }
    return false;
}

/**
 * `key` was just confirmed written to the store. If its owner has a
 * logout on record, note that this key is newer than that logout.
 * Returns false if that note could not be persisted — the caller must
 * then not report the key as durably saved, because the next launch
 * would sweep it.
 */
function exemptFromPendingSweep(key: string): boolean {
    let touched = false;
    for (const [userId, savedSince] of pendingSweeps) {
        if (isUserCredentialKey(userId, key) && !savedSince.has(key)) {
            savedSince.add(key);
            touched = true;
        }
    }
    return touched ? savePendingSweeps() : true;
}

function announceKeysChanged(): void {
    try {
        window.dispatchEvent(new CustomEvent(PROVIDER_STATUS_EVT));
    } catch {
        /* non-DOM environment */
    }
}

export interface KeyStore {
  get(providerId: string, field: string): string | null;
  set(providerId: string, field: string, value: string): void;
  clear(providerId: string, field: string): void;
  has(providerId: string, field: string): boolean;
}

export type KeyStoreStatus =
    /** `initKeyStore()` has not finished yet. */
    | 'pending'
    /** Nothing has ever been stored — the credential store has not been contacted. */
    | 'idle'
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
            // Marker first: without it the next launch would not look in
            // the store, so the key would be saved yet appear lost.
            if (!markStoreInUse()) throw new MarkerNotPersisted();
            await invoke('secure_store_put', { entries: { [k]: value } });
            // Saved after a still-pending logout of this user: record that,
            // or the next launch would delete it as part of that logout.
            if (!exemptFromPendingSweep(k)) {
                throw new Error('could not record that this key is newer than a pending logout');
            }
            stored = true;
            if (status === 'idle') status = 'secure';
            if (cache.get(k) === value) unsaved.delete(k);
            // Safely stored — a leftover plaintext copy is now redundant.
            legacyRemove(k);
        },
        warnNotPersisted,
    );
    return stored;
}

/** Resolves true once the keys are confirmed gone from the credential store. */
async function persistRemove(keys: string[]): Promise<boolean> {
    let removed = false;
    await enqueue(
        async () => {
            await invoke('secure_store_remove', { keys });
            removed = true;
        },
        () => {
            toast(
                'warning',
                `無法從${credentialStoreName()}刪除金鑰`,
                '請重新啟動 App 後再清除一次。',
            );
        },
    );
    return removed;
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
        const known = cache.has(k);
        cache.delete(k);
        legacyRemove(k);
        // Reflect intent even when the plaintext delete failed.
        cleared.add(k);
        // Nothing of ours can be in the credential store → don't touch it.
        if (known || status !== 'idle') void persistRemove([k]);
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
 *   2. persist the in-use marker (the next launch needs it to find the
 *      keys once the plaintext is gone) — abort if that fails;
 *   3. one `secure_store_put` — the Rust side writes, reads back and
 *      compares before returning Ok;
 *   4. only then delete the plaintext copies.
 * A failure or crash before step 4 leaves localStorage intact and the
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
    if (!markStoreInUse()) throw new MarkerNotPersisted();
    await invoke('secure_store_put', { entries });
    for (const k of keys) {
        if (!cache.has(k)) cache.set(k, entries[k]);
        legacyRemove(k);
    }
    return keys.length;
}

/**
 * Put what the store holds into the cache. Returns the keys that must be
 * deleted from the store instead: credentials of users who logged out
 * before we could see them.
 */
function adoptVault(vault: Record<string, string> | null | undefined): string[] {
    const swept: string[] = [];
    for (const [k, v] of Object.entries(vault ?? {})) {
        if (typeof v !== 'string') continue;
        // Keys set or cleared while the load was in flight win.
        if (cache.has(k)) continue;
        if (isPendingSweepKey(k)) {
            swept.push(k);
            continue;
        }
        if (!cleared.has(k)) cache.set(k, v);
    }
    return swept;
}

/** Finish logouts recorded while the store's content was unknown. */
async function completePendingSweeps(swept: string[]): Promise<void> {
    if (pendingSweeps.size === 0) return;
    // Keep the record if the delete failed — the next launch retries.
    if (swept.length > 0 && !(await persistRemove(swept))) return;
    pendingSweeps.clear();
    savePendingSweeps();
}

async function loadAndMigrate(load: Promise<Record<string, string> | null>): Promise<number> {
    const vault = await load;
    const swept = adoptVault(vault);
    await completePendingSweeps(swept);
    const migrated = await migrateLegacy();
    status = 'secure';
    // An empty vault needs no visit next launch.
    const remaining = Object.keys(vault ?? {}).length - swept.length;
    if (migrated === 0 && remaining === 0 && unsaved.size === 0 && pendingSweeps.size === 0) {
        clearStoreInUse();
    }
    announceKeysChanged();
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
            if (event.payload !== self) void refreshFromVault().then(announceKeysChanged);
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
            if (isPendingSweepKey(k)) {
                cache.delete(k);
                continue;
            }
            cleared.delete(k);
            cache.set(k, v);
        }
    } catch (err) {
        console.warn('[keyStore] refresh from credential store failed:', String(err));
    }
}

let initPromise: Promise<KeyStoreInitResult> | null = null;

/**
 * Start loading keys from the OS credential store and migrating legacy
 * plaintext keys — in the background. main.tsx calls this WITHOUT
 * awaiting it, so the first paint never depends on the credential store
 * (a locked keychain makes macOS show a password prompt and the call
 * blocks until the user answers).
 *
 * The returned promise resolves once the outcome is known; it never
 * rejects. If nothing was ever stored (`idle`) the credential store is
 * not contacted at all.
 */
export function initKeyStore(): Promise<KeyStoreInitResult> {
    initPromise ??= runInit();
    return initPromise;
}

/**
 * For async callers that are about to read a key: wait — briefly — for
 * the background load, so a request fired in the first moments after
 * launch still sees the stored key. Resolves immediately when there is
 * nothing to wait for; never waits longer than `maxMs`.
 */
export async function keyStoreSettled(maxMs = 1500): Promise<void> {
    if (status !== 'pending' || !initPromise) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
        initPromise,
        new Promise<void>((resolve) => { timer = setTimeout(resolve, maxMs); }),
    ]);
    if (timer) clearTimeout(timer);
}

async function runInit(): Promise<KeyStoreInitResult> {
    // Listening for other windows' changes does not touch the store.
    void watchOtherWindows();

    loadPendingSweeps();
    const hadLegacy = listLegacyKeys().length > 0;
    if (!hadLegacy && !storeInUse()) {
        // No marker ⇒ nothing was ever put in the store (the marker is
        // written and verified before every write), so there is nothing
        // to read and nothing left for a recorded logout to remove.
        status = 'idle';
        if (pendingSweeps.size > 0) {
            pendingSweeps.clear();
            savePendingSweeps();
        }
        return { status, migrated: 0 };
    }

    const work = loadAndMigrate(invoke<Record<string, string> | null>('secure_store_load'));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), LOAD_TIMEOUT_MS);
    });

    try {
        const outcome = await Promise.race([work, timeout]);
        if (outcome === 'timeout') {
            // An OS permission prompt is probably still open. If the user
            // answers later the keys appear then.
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
        // The user must know: either existing keys are still unprotected
        // (legacy), or saved keys could not be read this session.
        toast(
            'warning',
            `${credentialStoreName()}無法使用`,
            hadLegacy
                ? '已存的金鑰暫時維持原本未加密的存放方式；下次啟動會再試一次。'
                : '暫時讀不到已存的金鑰；解鎖後重新啟動 App 即可。',
        );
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

    // We may not know yet what the store holds for this user (background
    // load still running, or the store is not answering). Record the
    // logout so those keys are deleted — not handed back to the cache —
    // the moment the store can be read, even if that is a later launch.
    // A fresh record (no exemptions): this logout also covers anything the
    // user saved since an earlier, still unfinished one.
    if (status === 'pending' || status === 'unavailable' || pendingSweeps.has(userId)) {
        pendingSweeps.set(userId, new Set());
        savePendingSweeps();
    }

    const targets = new Set<string>();
    for (const k of cache.keys()) {
        if (isUserCredentialKey(userId, k)) targets.add(k);
    }
    // Plaintext copies that were never migrated (credential store unavailable).
    for (const k of listLegacyKeys()) {
        if (isUserCredentialKey(userId, k)) targets.add(k);
    }
    if (targets.size === 0) return;

    for (const k of targets) {
        cache.delete(k);
        unsaved.delete(k);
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
    pendingSweeps.clear();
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
