/**
 * Storage-failure tests for keyStore — Phase 7 W14, reworked for #167.
 *
 * Keys now go to the OS credential store instead of localStorage. A
 * failing store (no keyring, access denied) must not blow up the provider
 * config dialog, must not silently fall back to plaintext, and must tell
 * the user once.
 *
 * `vi.resetModules` between tests so the 5s toast throttle doesn't bleed
 * across cases.
 */

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { setMockInvokeResult } from '../../../test/setup';

describe('keyStore — storage failure safety (W14)', () => {
    let warnSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
        vi.resetModules();
        warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
        warnSpy.mockRestore();
    });

    it('stores and reads a key normally', async () => {
        const { keyStore } = await import('../keyStore');
        keyStore.set('openai', 'apiKey', 'sk-test-123');
        expect(keyStore.get('openai', 'apiKey')).toBe('sk-test-123');
        expect(keyStore.has('openai', 'apiKey')).toBe(true);
    });

    it('does NOT throw when the credential store rejects the write', async () => {
        setMockInvokeResult('secure_store_put', new Error('no keyring'));
        const { keyStore, __flushKeyStoreWrites } = await import('../keyStore');
        expect(() => keyStore.set('anthropic', 'apiKey', 'sk-ant-foo')).not.toThrow();
        await expect(__flushKeyStoreWrites()).resolves.toBeUndefined();
        // Usable for this session…
        expect(keyStore.get('anthropic', 'apiKey')).toBe('sk-ant-foo');
    });

    it('never falls back to plaintext localStorage when the store fails', async () => {
        setMockInvokeResult('secure_store_put', new Error('no keyring'));
        const setSpy = vi.spyOn(localStorage, 'setItem');
        const { keyStore, __flushKeyStoreWrites } = await import('../keyStore');
        try {
            keyStore.set('anthropic', 'apiKey', 'sk-ant-foo');
            await __flushKeyStoreWrites();
            // The only thing ever written is the non-secret in-use marker.
            expect(setSpy.mock.calls.filter(([k]) => k !== 'classnote-credential-store-in-use')).toEqual([]);
            expect(localStorage.getItem('llm.default_user.anthropic.apiKey')).toBeNull();
        } finally {
            setSpy.mockRestore();
        }
    });

    it('does NOT throw when deleting a legacy plaintext entry hits SecurityError', async () => {
        const { keyStore } = await import('../keyStore');
        keyStore.set('openai', 'apiKey', 'sk-x');
        const rmSpy = vi
            .spyOn(localStorage, 'removeItem')
            .mockImplementation(() => {
                throw new DOMException('blocked', 'SecurityError');
            });
        try {
            expect(() => keyStore.clear('openai', 'apiKey')).not.toThrow();
            expect(keyStore.has('openai', 'apiKey')).toBe(false);
        } finally {
            rmSpy.mockRestore();
        }
    });

    it('tells the user once when a key could not be saved', async () => {
        setMockInvokeResult('secure_store_put', new Error('no keyring'));
        const { keyStore, __flushKeyStoreWrites } = await import('../keyStore');
        const { toastService } = await import('../../toastService');
        const toastSpy = vi.spyOn(toastService, 'warning');
        try {
            keyStore.set('openai', 'apiKey', 'sk-toast');
            keyStore.set('gemini', 'apiKey', 'sk-toast-2');
            await __flushKeyStoreWrites();
            await vi.waitFor(() => {
                expect(toastSpy).toHaveBeenCalledTimes(1);
            });
            const text = toastSpy.mock.calls[0].join(' ');
            expect(text).toContain('只保留到關閉 App');
            expect(text).not.toContain('sk-toast');
        } finally {
            toastSpy.mockRestore();
        }
    });
});
