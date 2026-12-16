import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { fetch } from '@tauri-apps/plugin-http';
import { describe, it, expect, vi } from 'vitest';
import { usageTracker } from '../../../services/llm/usageTracker';
import { keyStore } from '../../../services/llm/keyStore';
import { resolveActiveProvider } from '../../../services/llm/registry';
import { summarize } from '../../../services/llm/tasks';
import { getDefaultProvider, setDefaultProvider } from '../../../services/llm/defaultProvider';
import { readLocalConnection, saveLocalConnection } from '../../../services/llm/providers/local-openai';
import { PCloud } from '../ProfilePanes';

vi.mock('../useAppSettings', () => ({
    useAppSettings: () => ({ settings: {}, update: vi.fn() }),
}));

describe('AI settings', () => {
    it('distinguishes model discovery from chat and clears results on edits without saving', async () => {
        vi.mocked(fetch)
            .mockResolvedValueOnce(Response.json({ data: [{ id: 'one' }, { id: 'two' }] }))
            .mockResolvedValueOnce(new Response('', { status: 401 }))
            .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'OK' } }] }));
        render(<PCloud />);
        const card = within(screen.getByRole('group', { name: '本機 AI' }));
        fireEvent.click(card.getByRole('button', { name: '設定' }));
        fireEvent.click(screen.getByRole('button', { name: '讀取模型' }));
        const picker = await screen.findByRole('combobox');
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(screen.getByText(/不傳課堂內容/)).toBeVisible();
        fireEvent.click(screen.getByRole('button', { name: '測試對話' }));
        expect(await screen.findByRole('alert')).toHaveTextContent('HTTP 401');
        fireEvent.change(picker, { target: { value: 'two' } });
        expect(screen.queryByRole('alert')).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: '測試對話' }));
        expect(await screen.findByText(/已收到 two 的回覆/)).toBeVisible();
        fireEvent.change(screen.getByLabelText('本機 API 網址'), { target: { value: 'http://localhost:4141/v1' } });
        expect(screen.queryByText(/已收到 two 的回覆/)).toBeNull();
        expect(screen.queryByRole('button', { name: '測試對話' })).toBeNull();
        expect(readLocalConnection()).toBeNull();
        expect(getDefaultProvider()).toBeUndefined();
    });

    it('keeps a saved PAT out of the form and only replaces it on explicit input', () => {
        keyStore.set('github-models', 'pat', 'test-token');
        render(<PCloud />);
        const card = within(screen.getByRole('group', { name: 'GitHub Models' }));
        expect(card.getByText('已設定')).toBeInTheDocument();
        fireEvent.click(card.getByRole('button', { name: '管理' }));
        const field = screen.getByLabelText('API Key');
        expect(field).toHaveAttribute('type', 'password');
        expect(field).toHaveValue('');
        expect(screen.getByText(/傳給 GitHub 驗證身分/)).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: '儲存並設為預設' }));
        expect(keyStore.get('github-models', 'pat')).toBe('test-token');
        expect(getDefaultProvider()).toBe('github-models');
        fireEvent.click(card.getByRole('button', { name: '管理' }));
        fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'replacement' } });
        fireEvent.click(screen.getByRole('button', { name: '儲存並設為預設' }));
        expect(keyStore.get('github-models', 'pat')).toBe('replacement');
    });

    it('loads local models, pins the selection, and clears it without a token', async () => {
        vi.mocked(fetch).mockResolvedValueOnce(Response.json({ data: [
            { id: 'small-model' }, { id: 'qwen3-vl-30b' },
        ] }));
        render(<PCloud />);
        const card = within(screen.getByRole('group', { name: '本機 AI' }));
        fireEvent.click(card.getByRole('button', { name: '設定' }));
        const dialog = within(screen.getByRole('dialog', { name: '設定 本機 AI' }));
        expect(dialog.queryByText('API Key')).toBeNull();
        expect(dialog.getByLabelText('本機 API 網址')).toHaveValue('http://127.0.0.1:1234/v1');
        expect(dialog.getByRole('button', { name: '儲存並設為預設' })).toBeDisabled();
        fireEvent.click(dialog.getByRole('button', { name: '讀取模型' }));
        const picker = await dialog.findByRole('combobox');
        fireEvent.change(picker, { target: { value: 'qwen3-vl-30b' } });
        fireEvent.click(dialog.getByRole('button', { name: '儲存並設為預設' }));
        expect(getDefaultProvider()).toBe('local-openai');
        expect(readLocalConnection()).toEqual({
            endpoint: 'http://127.0.0.1:1234/v1', model: 'qwen3-vl-30b',
        });
        expect(card.getByText('DEFAULT')).toBeInTheDocument();
        fireEvent.click(card.getByRole('button', { name: '管理' }));
        fireEvent.click(screen.getByRole('button', { name: '清除本機設定' }));
        expect(readLocalConnection()).toBeNull();
        expect(getDefaultProvider()).toBe('local-openai');
    });

    it('keeps summaries off the cloud when the selected local model is cleared', async () => {
        keyStore.set('github-models', 'pat', 'synthetic-only');
        saveLocalConnection({ endpoint: 'http://127.0.0.1:1234/v1', model: 'test-model' });
        setDefaultProvider('local-openai');
        render(<PCloud />);
        const card = within(screen.getByRole('group', { name: '本機 AI' }));
        fireEvent.click(card.getByRole('button', { name: '管理' }));
        fireEvent.click(screen.getByRole('button', { name: '清除本機設定' }));
        expect(keyStore.has('github-models', 'pat')).toBe(true);
        expect(await resolveActiveProvider()).toBeNull();
        await expect(summarize({ content: 'Synthetic CS 101 transcript', language: 'en' }))
            .rejects.toMatchObject({ kind: 'auth' });
        expect(fetch).not.toHaveBeenCalled();
    });

    it('invalidates the chosen model after an endpoint edit and refuses a remote URL', async () => {
        render(<PCloud />);
        const card = within(screen.getByRole('group', { name: '本機 AI' }));
        fireEvent.click(card.getByRole('button', { name: '設定' }));
        fireEvent.change(screen.getByLabelText('本機 API 網址'), { target: { value: 'http://evil.example:1234/v1' } });
        fireEvent.click(screen.getByRole('button', { name: '讀取模型' }));
        expect(await screen.findByRole('alert')).toHaveTextContent('請輸入本機網址');
        expect(screen.getByRole('button', { name: '儲存並設為預設' })).toBeDisabled();
        expect(fetch).not.toHaveBeenCalled();
    });

    it('updates the real usage figures while the pane is open', () => {
        usageTracker.clear();
        render(<PCloud />);
        expect(screen.queryByText('精修 Provider 覆寫')).toBeNull();
        act(() => {
            usageTracker.record({
                providerId: 'local-openai', model: 'test', task: 'chat', inputTokens: 119, outputTokens: 4,
            });
        });
        expect(screen.getByText('119')).toBeInTheDocument();
        expect(screen.getByText('4')).toBeInTheDocument();
        expect(screen.getByText('123')).toBeInTheDocument();
    });

    it('lets users clear old OpenAI keys without claiming that API key mode works', () => {
        keyStore.set('openai', 'apiKey', 'legacy-test-key');
        render(<PCloud />);
        const card = within(screen.getByRole('group', { name: 'OpenAI' }));
        expect(card.getByText('已存 API key · 尚未支援')).toBeInTheDocument();
        fireEvent.click(card.getByRole('button', { name: '設定…' }));
        expect(screen.queryByDisplayValue('legacy-test-key')).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: '清除已存的 key' }));
        expect(keyStore.has('openai', 'apiKey')).toBe(false);
    });
});
