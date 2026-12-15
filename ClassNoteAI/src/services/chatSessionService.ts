/**
 * 對話會話管理服務
 * 支持多對話、持久化、歷史壓縮機制
 * 使用 SQLite 存儲 (通過 Tauri invoke)
 */

import { invoke } from '@tauri-apps/api/core';
import { chat as llmChat } from './llm';
import { authService } from './authService';

export interface ChatMessage {
    id: string;
    role: 'user' | 'assistant';
    content: string;
    timestamp: string;
    sources?: Array<{ text: string; sourceType: string; pageNumber?: number; similarity: number }>;
    /** Optional token usage for this message — surfaced inline in the UI
     *  as grey "in:N out:M" next to the message footer. Only populated on
     *  the assistant side; user messages don't cost tokens. */
    usage?: { inputTokens: number; outputTokens: number };
}

export interface ChatSession {
    id: string;
    lectureId: string | null; // null = 全局對話
    title: string;
    messages: ChatMessage[];
    summary?: string; // 超過 10 條時的對話摘要
    createdAt: string;
    updatedAt: string;
    isDeleted?: boolean;
}

const STORAGE_KEY = 'chat_sessions'; // For migration
const MAX_HISTORY_LENGTH = 10; // 超過此數量觸發壓縮

class ChatSessionService {
    private userId: string = '';
    private migrationDone: boolean = false;

    /**
     * 初始化服務 (設置 userId)
     */
    public async init(): Promise<void> {
        const user = authService.getUser();
        // cp75.7 — align with the rest of the codebase. Other stores
        // (storageService.saveCourse, getUserIdSegment, settings keys)
        // all default to 'default_user'. This service used to default
        // to 'default' which created an inconsistent partition: chat
        // sessions saved during the no-auth boot window vanished after
        // login (queries filter by 'default_user').
        this.userId = user?.username || 'default_user';
        await this.migrateFromLocalStorage(this.userId);
    }

    /**
     * cp75.5 — drop the cached userId so subsequent calls re-read from
     * authService. Called by AuthContext.resetUserScopedState() on
     * logout AND login so a user-switch in the same session doesn't
     * keep targeting the previous account's chat history.
     */
    public resetUserId(): void {
        this.userId = '';
        this.migrationDone = false;
    }

    private async currentUser(): Promise<string> {
        const owner = authService.getUserIdSegment();
        if (this.userId !== owner) {
            this.resetUserId();
            await this.init();
        }
        if (owner !== authService.getUserIdSegment()) throw new Error('帳號已變更，請重新開啟對話。');
        return owner;
    }

    /**
     * 從 localStorage 遷移到 SQLite (僅執行一次)
     */
    private async migrateFromLocalStorage(owner: string): Promise<void> {
        if (this.migrationDone) return;

        try {
            const data = localStorage.getItem(STORAGE_KEY);
            if (!data) {
                this.migrationDone = true;
                return;
            }

            const sessions: ChatSession[] = JSON.parse(data);
            if (sessions.length === 0) {
                this.migrationDone = true;
                return;
            }

            console.log(`[ChatSessionService] 遷移 ${sessions.length} 個對話從 localStorage 到 SQLite...`);

            // Legacy rows were shared. Keep unowned rows on disk instead of
            // claiming other accounts' conversations at first login.
            const { storageService } = await import('./storageService');
            const owned = new Set((await storageService.listLectures()).map(l => l.id));
            const remaining: ChatSession[] = [];
            for (const session of sessions) {
                if (authService.getUserIdSegment() !== owner) return;
                if (!session.lectureId || !owned.has(session.lectureId) || session.isDeleted) {
                    remaining.push(session);
                    continue;
                }
                // Save session
                await invoke('save_chat_session', {
                    id: session.id,
                    lectureId: session.lectureId,
                    userId: owner,
                    title: session.title,
                    summary: session.summary || null,
                    createdAt: session.createdAt,
                    updatedAt: session.updatedAt,
                    isDeleted: false,
                });

                // Save messages (cp75.21: pass userId for ownership verify)
                for (const msg of session.messages) {
                    await invoke('save_chat_message', {
                        id: msg.id,
                        sessionId: session.id,
                        role: msg.role,
                        content: msg.content,
                        sources: msg.sources ? JSON.stringify(msg.sources) : null,
                        timestamp: msg.timestamp,
                        userId: owner,
                    });
                }
            }

            if (authService.getUserIdSegment() !== owner || localStorage.getItem(STORAGE_KEY) !== data) return;
            if (remaining.length) localStorage.setItem(STORAGE_KEY, JSON.stringify(remaining));
            else localStorage.removeItem(STORAGE_KEY);
            this.migrationDone = true;
        } catch (error) {
            console.error('[ChatSessionService] 遷移失敗:', error);
        }
    }

    /**
     * 獲取所有對話 (from SQLite)
     */
    public async getAllSessions(): Promise<ChatSession[]> {
        try {
            const owner = await this.currentUser();
            const [rawSessions, rawMessages] = await Promise.all([
                invoke<any[]>('get_all_chat_sessions', { userId: owner }),
                invoke<any[]>('get_all_chat_messages', { userId: owner }),
            ]);
            if (authService.getUserIdSegment() !== owner) return [];

            // Parse sessions
            const sessions: ChatSession[] = rawSessions.filter(s => s[2] === owner).map((s: any) => ({
                id: s[0],
                lectureId: s[1],
                title: s[3],
                messages: [],
                summary: s[4],
                createdAt: s[5],
                updatedAt: s[6],
                isDeleted: s[7],
            }));

            // Parse messages and assign to sessions
            const messagesMap = new Map<string, ChatMessage[]>();
            for (const m of rawMessages) {
                const sessionId = m[1];
                if (!messagesMap.has(sessionId)) {
                    messagesMap.set(sessionId, []);
                }
                messagesMap.get(sessionId)!.push({
                    id: m[0],
                    role: m[2] as 'user' | 'assistant',
                    content: m[3],
                    sources: m[4] ? JSON.parse(m[4]) : undefined,
                    timestamp: m[5],
                });
            }

            for (const session of sessions) {
                session.messages = messagesMap.get(session.id) || [];
            }

            // Filter out deleted sessions
            return sessions.filter(s => !s.isDeleted);
        } catch (error) {
            console.error('[ChatSessionService] 獲取對話失敗:', error);
            throw error;
        }
    }

    /**
     * 獲取指定課堂的對話列表
     */
    public async getSessionsByLecture(lectureId?: string): Promise<ChatSession[]> {
        const all = await this.getAllSessions();

        // 按更新時間降序
        const sorted = all.sort((a, b) =>
            new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
        );

        return sorted.filter(session => session.lectureId === (lectureId ?? null));
    }

    /**
     * 獲取單個對話
     */
    public async getSession(sessionId: string): Promise<ChatSession | null> {
        const all = await this.getAllSessions();
        return all.find(s => s.id === sessionId) || null;
    }

    /**
     * 創建新對話
     */
    public async createSession(lectureId: string | null, title?: string): Promise<ChatSession> {
        const owner = await this.currentUser();

        const now = new Date().toISOString();
        const session: ChatSession = {
            id: crypto.randomUUID(),
            lectureId,
            title: title || this.generateDefaultTitle(),
            messages: [],
            createdAt: now,
            updatedAt: now,
        };

        // A missing lecture must never become a global conversation.
        await invoke('save_chat_session', {
            id: session.id,
            lectureId,
            userId: owner,
            title: session.title,
            summary: null,
            createdAt: session.createdAt,
            updatedAt: session.updatedAt,
            isDeleted: false,
        });
        return session;
    }

    /**
     * 更新對話標題
     */
    public async updateTitle(sessionId: string, title: string): Promise<void> {
        const session = await this.getSession(sessionId);
        if (!session) return;

        const now = new Date().toISOString();
        await invoke('save_chat_session', {
            id: session.id,
            lectureId: session.lectureId,
            userId: this.userId,
            title: title,
            summary: session.summary || null,
            createdAt: session.createdAt,
            updatedAt: now,
            isDeleted: false,
        });
    }

    /**
     * 添加消息到對話
     */
    public async addMessage(sessionId: string, message: ChatMessage): Promise<void> {
        const owner = await this.currentUser();

        // Save message (cp75.21: pass userId for ownership verify)
        await invoke('save_chat_message', {
            id: message.id,
            sessionId: sessionId,
            role: message.role,
            content: message.content,
            sources: message.sources ? JSON.stringify(message.sources) : null,
            timestamp: message.timestamp,
            userId: owner,
        });

        // Update session's updatedAt and potentially title
        const session = await this.getSession(sessionId);
        if (session) {
            let title = session.title;
            // 自動生成標題 (第一條用戶消息)
            if (session.messages.length === 1 && session.messages[0].id === message.id && message.role === 'user') {
                title = message.content.slice(0, 30) + (message.content.length > 30 ? '...' : '');
            }

            const now = new Date().toISOString();
            await invoke('save_chat_session', {
                id: session.id,
                lectureId: session.lectureId,
                userId: this.userId,
                title: title,
                summary: session.summary || null,
                createdAt: session.createdAt,
                updatedAt: now,
                isDeleted: false,
            });
        }
    }

    /**
     * 刪除對話 (軟刪除)
     */
    public async deleteSession(sessionId: string): Promise<void> {
        const session = await this.getSession(sessionId);
        if (!session) return;

        const now = new Date().toISOString();
        await invoke('save_chat_session', {
            id: session.id,
            lectureId: session.lectureId,
            userId: this.userId,
            title: session.title,
            summary: session.summary || null,
            createdAt: session.createdAt,
            updatedAt: now,
            isDeleted: true,
        });

        console.log(`[ChatSessionService] 刪除對話: ${sessionId}`);
    }

    /**
     * 獲取用於 LLM 的對話歷史
     */
    public async getHistoryForLLM(sessionId: string): Promise<{ role: string; content: string }[]> {
        const session = await this.getSession(sessionId);
        if (!session) return [];

        const messages = session.messages.filter(m =>
            m.content.trim() && !(m.role === 'assistant' && m.content.startsWith('抱歉，生成回答時發生錯誤：'))
        );

        if (messages.length <= MAX_HISTORY_LENGTH) {
            return messages.map(m => ({
                role: m.role,
                content: m.content,
            }));
        }

        // Refresh the summary in batches and keep every turn after its
        // boundary. Reusing the first summary plus only the newest message
        // used to discard every intervening reply.
        const boundary = Math.floor((messages.length - 1) / MAX_HISTORY_LENGTH) * MAX_HISTORY_LENGTH;
        let summary = session.summary;
        if (!summary || messages.length === boundary + 1) {
            summary = await this.generateSummary(messages.slice(0, boundary));
            if (summary) await this.updateSummary(sessionId, summary);
        }
        const recent = messages.slice(summary ? boundary : -MAX_HISTORY_LENGTH)
            .map(m => ({ role: m.role, content: m.content }));
        return summary ? [{ role: 'system', content: '以下是之前對話的摘要：\n' + summary }, ...recent] : recent;
    }

    private async generateSummary(oldMessages: ChatMessage[]): Promise<string> {
        const historyText = oldMessages
            .map(m => `${m.role === 'user' ? '用戶' : 'AI'}: ${m.content}`)
            .join('\n');

        const prompt = `請將以下對話歷史總結為簡潔的摘要（100字以內）：\n\n${historyText}`;

        try {
            const summary = await llmChat([
                { role: 'system', content: '你是一個對話摘要助手，請用繁體中文簡潔總結對話要點。' },
                { role: 'user', content: prompt },
            ]);
            return summary;
        } catch (error) {
            console.error('[ChatSessionService] 摘要生成失敗:', error);
            return '';
        }
    }

    /**
     * 更新對話摘要
     */
    private async updateSummary(sessionId: string, summary: string): Promise<void> {
        const session = await this.getSession(sessionId);
        if (!session) return;

        const now = new Date().toISOString();
        await invoke('save_chat_session', {
            id: session.id,
            lectureId: session.lectureId,
            userId: this.userId,
            title: session.title,
            summary: summary,
            createdAt: session.createdAt,
            updatedAt: now,
            isDeleted: false,
        });
    }

    /**
     * 生成默認標題
     */
    private generateDefaultTitle(): string {
        const now = new Date();
        return `對話 ${now.getMonth() + 1}/${now.getDate()} ${now.getHours()}:${String(now.getMinutes()).padStart(2, '0')}`;
    }

    /**
     * 清除指定課堂的所有對話 (軟刪除)
     */
    public async clearByLecture(lectureId: string): Promise<void> {
        const all = await this.getAllSessions();
        for (const session of all.filter(s => s.lectureId === lectureId)) {
            await this.deleteSession(session.id);
        }
    }
}

export const chatSessionService = new ChatSessionService();
