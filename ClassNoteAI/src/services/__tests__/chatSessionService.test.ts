import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { chatSessionService } from '../chatSessionService';

const identity = vi.hoisted(() => ({ username: 'alice' }));
vi.mock('../authService', () => ({
    authService: { getUser: () => identity, getUserIdSegment: () => identity.username },
}));
vi.mock('../llm', () => ({ chat: vi.fn(async () => 'Summary') }));
vi.mock('../storageService', () => ({
    storageService: { listLectures: async () => [{ id: 'lecture-a' }] },
}));

const now = '2026-04-28T00:00:00.000Z';
const sessions = [
    ['a', 'lecture-a', 'alice', 'A', null, now, now, false],
    ['b', 'lecture-b', 'alice', 'B', null, now, now, false],
    ['global', null, 'alice', 'Global', null, now, now, false],
    ['other', 'lecture-a', 'bob', 'Not mine', null, now, now, false],
];

beforeEach(() => {
    identity.username = 'alice';
    chatSessionService.resetUserId();
    localStorage.clear();
    vi.mocked(invoke).mockImplementation(async cmd => {
        if (cmd === 'get_all_chat_sessions') return sessions;
        if (cmd === 'get_all_chat_messages') return [];
        return undefined;
    });
});

describe('SQLite chat sessions', () => {
    it('returns only sessions for the current account and exact lecture', async () => {
        const rows = await chatSessionService.getSessionsByLecture('lecture-a');
        expect(rows.map(row => row.id)).toEqual(['a']);
        expect((await chatSessionService.getSessionsByLecture()).map(row => row.id)).toEqual(['global']);
        identity.username = 'bob';
        expect((await chatSessionService.getSessionsByLecture('lecture-a')).map(row => row.id)).toEqual(['other']);
    });

    it('never retries a rejected lecture write as a global conversation', async () => {
        vi.mocked(invoke).mockRejectedValueOnce(new Error('FOREIGN KEY constraint failed'));
        await expect(chatSessionService.createSession('gone')).rejects.toThrow('FOREIGN KEY');
        expect(invoke).toHaveBeenCalledTimes(1);
        expect(invoke).toHaveBeenCalledWith('save_chat_session', expect.objectContaining({
            lectureId: 'gone', userId: 'alice',
        }));
    });

    it('does not copy unowned legacy sessions to whoever signs in first', async () => {
        const legacy = sessions.slice(0, 3).map(([id, lectureId]) => ({
            id, lectureId, messages: [], createdAt: now, updatedAt: now,
        }));
        localStorage.setItem('chat_sessions', JSON.stringify(legacy));
        await chatSessionService.init();
        expect(invoke).toHaveBeenCalledTimes(1);
        expect(invoke).toHaveBeenCalledWith('save_chat_session', expect.objectContaining({ id: 'a', userId: 'alice' }));
        expect(JSON.parse(localStorage.getItem('chat_sessions')!)).toEqual(legacy.slice(1));
    });

    it('keeps the recent turns following an earlier compressed summary', async () => {
        const messages = Array.from({ length: 13 }, (_, i) => [
            'm' + i, 'a', i % 2 ? 'assistant' : 'user', 'turn ' + i, null, now,
        ]);
        vi.mocked(invoke).mockImplementation(async cmd => cmd === 'get_all_chat_sessions'
            ? [['a', 'lecture-a', 'alice', 'A', 'earlier turns', now, now, false]] : messages);
        const history = await chatSessionService.getHistoryForLLM('a');
        expect(history.slice(1).map(m => m.content)).toEqual(['turn 10', 'turn 11', 'turn 12']);
    });
});
