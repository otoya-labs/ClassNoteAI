import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { fetch } from '@tauri-apps/plugin-http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { keyStore } from '../../services/llm/keyStore';
import { getDefaultProvider } from '../../services/llm/defaultProvider';
import { readLocalConnection } from '../../services/llm/providers/local-openai';
import SetupWizard from '../SetupWizard';

vi.mock('../../services/storageService', () => ({
    storageService: { getAppSettings: vi.fn(async () => ({})), saveAppSettings: vi.fn() },
}));
vi.mock('../../services/consentService', () => ({
    consentService: { getRecordingConsentState: vi.fn(async () => ({ acknowledged: false })) },
}));

async function openProvider(name: RegExp) {
    const user = userEvent.setup();
    render(<SetupWizard onComplete={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: /開始設置/ }));
    await user.click(screen.getByRole('button', { name: /繼續/ }));
    await user.click(await screen.findByRole('button', { name }));
    return user;
}

describe('SetupWizard AI selection', () => {
    afterEach(() => vi.restoreAllMocks());

    it('makes clearing an existing token explicit and prevents stale tests and continuation', async () => {
        keyStore.set('github-models', 'pat', 'synthetic-a');
        const user = await openProvider(/GitHub Models/);
        await user.clear(screen.getByLabelText('GitHub PAT'));
        expect(screen.getByRole('button', { name: '測試連線' })).toBeDisabled();
        expect(screen.getByRole('button', { name: '儲存並繼續' })).toBeDisabled();
        expect(keyStore.has('github-models', 'pat')).toBe(true);
        await user.click(screen.getByRole('button', { name: '清除金鑰' }));
        expect(await screen.findByText('已清除金鑰。')).toBeInTheDocument();
        expect(keyStore.has('github-models', 'pat')).toBe(false);
    });

    it('stores the entered token on continue and blocks stale connection tests', async () => {
        const user = await openProvider(/GitHub Models/);
        const input = screen.getByLabelText('GitHub PAT');
        expect(screen.getByRole('button', { name: '儲存並繼續' })).toBeDisabled();
        await user.type(input, 'synthetic-a');
        await user.click(screen.getByRole('button', { name: '儲存' }));
        const test = screen.getByRole('button', { name: '測試連線' });
        expect(test).toBeEnabled();
        vi.mocked(fetch).mockResolvedValueOnce(Response.json([]));
        await user.click(test);
        expect(await screen.findByText(/model\(s\) available/)).toBeInTheDocument();
        await user.clear(input);
        await user.type(input, 'synthetic-b');
        expect(test).toBeDisabled();
        expect(screen.queryByText('已儲存')).toBeNull();
        expect(screen.queryByText(/model\(s\) available/)).toBeNull();
        await user.click(test);
        expect(fetch).toHaveBeenCalledTimes(1);
        await user.click(screen.getByRole('button', { name: '儲存並繼續' }));
        expect(await screen.findByText('錄音與隱私提醒')).toBeInTheDocument();
        expect(keyStore.get('github-models', 'pat')).toBe('synthetic-b');
        expect(getDefaultProvider()).toBe('github-models');
    });

    it('keeps the entered value and stays on the same step if saving fails', async () => {
        const user = await openProvider(/GitHub Models/);
        await user.type(screen.getByLabelText('GitHub PAT'), 'synthetic-value');
        vi.spyOn(keyStore, 'set').mockImplementationOnce(() => {});
        await user.click(screen.getByRole('button', { name: '儲存並繼續' }));
        expect(await screen.findByText(/無法儲存金鑰/)).toBeInTheDocument();
        expect(screen.getByLabelText('GitHub PAT')).toHaveValue('synthetic-value');
        expect(screen.queryByText('錄音與隱私提醒')).toBeNull();
    });

    it('allows a local model without opening a cloud provider or skipping setup', async () => {
        const user = await openProvider(/本機 AI/);
        const save = screen.getByRole('button', { name: '儲存並繼續' });
        expect(save).toBeDisabled();
        vi.mocked(fetch).mockResolvedValueOnce(Response.json({ data: [{ id: 'one' }, { id: 'two' }] }));
        await user.click(screen.getByRole('button', { name: '讀取模型' }));
        await user.selectOptions(await screen.findByRole('combobox'), 'two');
        await user.click(save);
        expect(await screen.findByText('錄音與隱私提醒')).toBeInTheDocument();
        expect(getDefaultProvider()).toBe('local-openai');
        expect(readLocalConnection()).toEqual({ endpoint: 'http://127.0.0.1:1234/v1', model: 'two' });
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(vi.mocked(fetch).mock.calls[0][0]).toBe('http://127.0.0.1:1234/v1/models');
    });

    it('groups local setup navigation and returns without saving', async () => {
        const user = await openProvider(/本機 AI/);
        const back = screen.getByRole('button', { name: '返回' });
        expect(back.parentElement).toContainElement(screen.getByRole('button', { name: '儲存並繼續' }));
        await user.click(back);
        expect(await screen.findByRole('button', { name: /跳過此步驟/ })).toBeVisible();
        expect(readLocalConnection()).toBeNull();
    });

    it('allows returning to the picker before authorizing ChatGPT', async () => {
        const user = await openProvider(/ChatGPT Subscription/);
        expect(screen.getByRole('button', { name: '繼續' })).toBeDisabled();
        await user.click(screen.getByRole('button', { name: '返回' }));
        expect(screen.getByRole('button', { name: /跳過此步驟/ })).toBeVisible();
    });
});
