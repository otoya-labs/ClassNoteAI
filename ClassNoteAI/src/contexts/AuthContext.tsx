import React, { createContext, useContext, useEffect, useState } from 'react';
import { authService, User } from '../services/authService';
import { recordingSessionService } from '../services/recordingSessionService';
import { toastService } from '../services/toastService';
import { taskTrackerService } from '../services/taskTrackerService';
import { clearAll as clearAllKeys } from '../services/llm/keyStore';

interface AuthContextType {
    user: User | null;
    login: (username: string) => Promise<boolean>;
    register: (username: string) => Promise<void>;
    logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
    const [user, setUser] = useState<User | null>(authService.getUser());

    useEffect(() => {
        const unsubscribe = authService.subscribe((u) => {
            setUser(u);
        });
        return unsubscribe;
    }, []);

    /**
     * cp75.4 — Shared cleanup sweep. Both `logout()` and `login()` call
     * this so switching users doesn't carry singletons / API keys / inbox
     * cache from the previous account into the next one.
     *
     * Steps (each wrapped in independent try/catch so partial failure
     * doesn't block the auth transition):
     *  1. recordingSessionService.reset() — bypass stop pipeline
     *  2. taskTrackerService.cancelAll() — drop in-flight LLM tasks
     *  3. clearAllKeys() — wipe llm.* API keys
     *  4. __resetInboxCache() — drop in-memory snooze/done state
     *
     * Phase 7 R-1 (Sprint 1) originally only ran on logout. Cp75.4 audit
     * caught: `setCurrentUser()` (used by cross-device sync) and direct
     * `login()` calls were skipping all four steps, so the second user
     * inherited keymapService overrides, keystore content (until clearAll),
     * recording session, and the inbox cache from the first user.
     */
    const resetUserScopedState = async (label: string) => {
        // cp75.7 — guard `recordingSessionService.reset()`: the JSDoc
        // explicitly marks it TEST-ONLY because it bypasses the stop
        // pipeline and leaks the AudioRecorder if a session is live.
        // Auth transitions in the middle of a recording need to flush
        // the recorder first; only then drop the singleton state.
        try {
            const state = recordingSessionService.getState();
            if (state.status === 'recording' || state.status === 'paused') {
                // Best-effort flush so the OS mic indicator doesn't stay
                // on after logout. mustFinalizeSync() drains transcribe +
                // saves subtitles; if it errors we still proceed to reset.
                await recordingSessionService.mustFinalizeSync().catch((err) =>
                    console.warn(
                        `[AuthContext.${label}] mustFinalizeSync failed`,
                        err,
                    ),
                );
            }
            recordingSessionService.reset();
        } catch (err) {
            console.warn(`[AuthContext.${label}] recording reset failed`, err);
        }
        try {
            taskTrackerService.cancelAll();
        } catch (err) {
            console.warn(`[AuthContext.${label}] taskTracker cancelAll failed`, err);
        }
        // Login can switch users without logging out. Only an explicit logout
        // should clear the active user's stored provider credentials.
        if (label === 'logout') {
            try {
                // clearAll never pretends: 'deferred' / 'failed' mean the keys
                // are not (yet) gone from the credential store, and it has
                // already told the user. Logging out still proceeds.
                const cleared = await clearAllKeys();
                if (cleared !== 'cleared') {
                    console.warn(`[AuthContext.${label}] stored credentials not cleared yet: ${cleared}`);
                }
            } catch (err) {
                console.warn(`[AuthContext.${label}] keyStore clear failed`, err);
            }
        }
        try {
            const { __resetInboxCache } = await import(
                '../services/inboxStateService'
            );
            __resetInboxCache();
        } catch (err) {
            console.warn(`[AuthContext.${label}] inbox cache reset failed`, err);
        }
        // cp75.5 — clear keymapService overrides so next user doesn't
        // inherit (and then accidentally persist) the previous user's
        // custom keyboard bindings. App.tsx will hydrate() the new user's
        // settings on next ready transition.
        try {
            const { keymapService } = await import('../services/keymapService');
            keymapService.__reset();
        } catch (err) {
            console.warn(`[AuthContext.${label}] keymap reset failed`, err);
        }
        // cp75.5 — chatSessionService caches a userId at first init. Force
        // it to re-read from authService so subsequent invokes target the
        // correct account. (No-op when service hasn't been loaded yet.)
        try {
            const { chatSessionService } = await import(
                '../services/chatSessionService'
            );
            (chatSessionService as { resetUserId?: () => void }).resetUserId?.();
        } catch (err) {
            console.warn(
                `[AuthContext.${label}] chatSession resetUserId failed`,
                err,
            );
        }
        // cp75.5 — kick the global settings-changed event so any mounted
        // useAppSettings consumers reload from the new user's namespace.
        try {
            window.dispatchEvent(new CustomEvent('classnote-settings-changed'));
        } catch (err) {
            console.warn(
                `[AuthContext.${label}] settings-changed dispatch failed`,
                err,
            );
        }
    };

    const login = async (username: string) => {
        // cp75.4: clear out any state left by a previous account before
        // attaching the new user (covers the no-explicit-logout flow,
        // e.g. switching users via UI without the logout button).
        await resetUserScopedState('login');
        return authService.login(username);
    };

    const register = async (username: string) => {
        return authService.register(username);
    };

    const logout = async () => {
        // Audio that could not be written lives only in memory, and the
        // cleanup below would drop it. RecordingStorageAlert offers the choices.
        const { status } = recordingSessionService.getState();
        if (status === 'recording' || status === 'paused') {
            await recordingSessionService.mustFinalizeSync().catch(() => false);
        }
        if (recordingSessionService.getState().unsaved) {
            toastService.warning('還沒登出', '有一堂課的錄音還沒存好，請先處理再登出。');
            return;
        }
        // Finalizing a recording and clearing provider keys both resolve the
        // owner from authService. Keep it set until cleanup finishes.
        try {
            await resetUserScopedState('logout');
        } finally {
            try {
                authService.logout();
            } catch (err) {
                console.warn('[AuthContext.logout] authService.logout failed', err);
            }
        }
    };

    return (
        <AuthContext.Provider value={{ user, login, register, logout }}>
            {children}
        </AuthContext.Provider>
    );
};

export const useAuth = () => {
    const context = useContext(AuthContext);
    if (!context) {
        throw new Error('useAuth must be used within an AuthProvider');
    }
    return context;
};
