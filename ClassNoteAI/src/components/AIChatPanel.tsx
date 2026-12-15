import React, { useState, useEffect, useRef, useCallback } from 'react';
import { Bot, Send, X, Loader2, Minus, Maximize2, Database, Zap, Plus, History, Trash2 } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import { authService } from '../services/authService';
import { requireAIContextAccess } from './h18/aiContextDerivation';
import { ragService, IndexingProgress } from '../services/ragService';
import { chatSessionService, ChatSession, ChatMessage } from '../services/chatSessionService';
import { chatStream as llmChatStream, usageTracker } from '../services/llm';
import s from './AIChatPanel.module.css';

// 重新導出 ChatMessage 類型供其他組件使用
export type { ChatMessage } from '../services/chatSessionService';

interface AIChatPanelProps {
    lectureId: string;
    isOpen: boolean;
    onClose: () => void;
    context?: {
        pdfText?: string;
        transcriptText?: string;
        pdfData?: ArrayBuffer;
    };
    currentPage?: number;
    onNavigateToPage?: (page: number) => void; // 回調跳轉到指定頁面
    // Fired after a successful (re)build so the parent NotesView can
    // re-derive Auto-Follow page embeddings from the fresh RAG index.
    onIndexRebuilt?: () => void;
    /**
     * Chrome variant:
     *   - `floating` (default) — absolute-positioned draggable panel.
     *   - `sidebar`  — inline column, no drag/resize, fills parent.
     *   - `detached` — mounted in AIChatWindow.tsx; fills its window.
     */
    displayMode?: 'floating' | 'sidebar' | 'detached';
}

const DEFAULT_WIDTH = 360;
const DEFAULT_HEIGHT = 480;
const MIN_WIDTH = 280;
const MIN_HEIGHT = 300;

function subscribeAccount(notify: () => void) {
    return authService.subscribe(notify);
}

// A detached window gets its lecture ID from a URL. Never trust that ID
// without checking the lecture and course against the signed-in account.
export default function AIChatPanel(props: AIChatPanelProps) {
    const owner = React.useSyncExternalStore(subscribeAccount, () => authService.getUserIdSegment());
    if (!props.isOpen) return null;
    return <LectureChatPanel key={JSON.stringify([owner, props.lectureId])} {...props} owner={owner} />;
}

function LectureChatPanel({
    owner,
    lectureId,
    isOpen,
    onClose,
    context,
    currentPage,
    onNavigateToPage,
    onIndexRebuilt,
    displayMode = 'floating',
}: AIChatPanelProps & { owner: string }) {
    const [messages, setMessages] = useState<ChatMessage[]>([]);
    const [input, setInput] = useState('');
    const [isLoading, setIsLoading] = useState(false);
    const [ready, setReady] = useState(false);
    const [error, setError] = useState('');
    const busy = useRef(false);
    const active = useRef<AbortController | null>(null);
    const [isMinimized, setIsMinimized] = useState(false);
    const [useRAG, setUseRAG] = useState(true);
    const [isIndexing, setIsIndexing] = useState(false);
    const [indexingProgress, setIndexingProgress] = useState<IndexingProgress | null>(null);
    const [hasIndex, setHasIndex] = useState(false);

    // 對話管理狀態
    const [currentSession, setCurrentSession] = useState<ChatSession | null>(null);
    const [sessions, setSessions] = useState<ChatSession[]>([]);
    const [showSessions, setShowSessions] = useState(false);

    // 視窗位置和大小
    const getDefaultPosition = () => ({ x: window.innerWidth - DEFAULT_WIDTH - 20, y: 100 });
    const [position, setPosition] = useState(getDefaultPosition);
    const [size, setSize] = useState({ width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT });

    const messagesEndRef = useRef<HTMLDivElement>(null);
    const panelRef = useRef<HTMLDivElement>(null);
    const dragRef = useRef({ isDragging: false, startX: 0, startY: 0, startPosX: 0, startPosY: 0 });
    const resizeRef = useRef({ isResizing: false, startX: 0, startY: 0, startWidth: 0, startHeight: 0 });

    // A key change discards drafts and state synchronously. Ignore pending
    // requests from the previous lecture, including reads during startup.
    useEffect(() => {
        const controller = new AbortController();
        active.current = controller;
        void (async () => {
            try {
                await requireAIContextAccess({ kind: 'lecture', lectureId }, owner);
                if (controller.signal.aborted) return;
                await Promise.all([loadChatHistory(), checkIndexStatus()]);
                if (!controller.signal.aborted) setReady(true);
            } catch (err) {
                if (!controller.signal.aborted) setError(String(err));
            }
        })();
        return () => controller.abort();
    }, [lectureId, owner]);

    // 檢查是否有 RAG 索引，沒有則自動建立
    const checkIndexStatus = async () => {
        try {
            const indexed = await ragService.hasIndex(lectureId);
            setHasIndex(indexed);

            // 如果沒有索引且有內容可索引，自動建立
            if (!indexed && !active.current?.signal.aborted && (context?.pdfData || context?.pdfText || context?.transcriptText)) {
                console.log('[AIChatPanel] 未檢測到索引，自動開始建立...');
                await buildIndex();
            }
        } catch (error) {
            console.error('[AIChatPanel] 檢查索引狀態失敗:', error);
        }
    };

    // 建立 RAG 索引 (統一使用 OCR 模式)
    const buildIndex = async (forceRefresh: boolean = false) => {
        if (isIndexing) return;

        setIsIndexing(true);
        try {
            let result;
            if (context?.pdfData) {
                // 使用 DeepSeek-OCR 模式識別 PDF
                console.log(`[AIChatPanel] 使用 OCR 模式建立索引 (強制刷新: ${forceRefresh})`);
                result = await ragService.indexLectureWithOCR(
                    lectureId,
                    context.pdfData,
                    context?.transcriptText || null,
                    (progress) => setIndexingProgress(progress),
                    forceRefresh
                );
            } else if (context?.pdfText || context?.transcriptText) {
                // 無 PDF 時使用文本模式 (僅錄音轉錄)
                console.log('[AIChatPanel] 使用文本模式建立索引 (無 PDF)');
                result = await ragService.indexLecture(
                    lectureId,
                    context?.pdfText || null,
                    context?.transcriptText || null,
                    (progress) => setIndexingProgress(progress)
                );
            }
            if (!result?.success || !result.chunksCount) throw new Error('找不到可建立索引的課堂資料。');
            if (active.current?.signal.aborted) return;
            setHasIndex(true);
            setError('');
            setIndexingProgress(null);
            // Tell the parent so Auto-Follow can re-hydrate page
            // embeddings from the fresh SQLite rows.
            onIndexRebuilt?.();
        } catch (error) {
            setError('建立索引失敗：' + String(error));
        } finally {
            setIsIndexing(false);
        }
    };

    // 自動滾動到底部
    useEffect(() => {
        messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }, [messages]);

    // 拖曳處理
    const handleMouseDown = useCallback((e: React.MouseEvent) => {
        if ((e.target as HTMLElement).closest('.drag-handle')) {
            dragRef.current = {
                isDragging: true,
                startX: e.clientX,
                startY: e.clientY,
                startPosX: position.x,
                startPosY: position.y,
            };
            e.preventDefault();
        }
    }, [position]);

    const handleMouseMove = useCallback((e: MouseEvent) => {
        if (dragRef.current.isDragging) {
            const dx = e.clientX - dragRef.current.startX;
            const dy = e.clientY - dragRef.current.startY;
            setPosition({
                x: Math.max(0, Math.min(window.innerWidth - size.width, dragRef.current.startPosX + dx)),
                y: Math.max(0, Math.min(window.innerHeight - size.height, dragRef.current.startPosY + dy)),
            });
        }
        if (resizeRef.current.isResizing) {
            const dx = e.clientX - resizeRef.current.startX;
            const dy = e.clientY - resizeRef.current.startY;
            setSize({
                width: Math.max(MIN_WIDTH, resizeRef.current.startWidth + dx),
                height: Math.max(MIN_HEIGHT, resizeRef.current.startHeight + dy),
            });
        }
    }, [size.height, size.width]);

    const handleMouseUp = useCallback(() => {
        dragRef.current.isDragging = false;
        resizeRef.current.isResizing = false;
    }, []);

    const handleResetPosition = useCallback(() => {
        setPosition(getDefaultPosition());
    }, []);

    useEffect(() => {
        window.addEventListener('mousemove', handleMouseMove);
        window.addEventListener('mouseup', handleMouseUp);
        return () => {
            window.removeEventListener('mousemove', handleMouseMove);
            window.removeEventListener('mouseup', handleMouseUp);
        };
    }, [handleMouseMove, handleMouseUp]);

    // 縮放處理
    const handleResizeStart = (e: React.MouseEvent) => {
        resizeRef.current = {
            isResizing: true,
            startX: e.clientX,
            startY: e.clientY,
            startWidth: size.width,
            startHeight: size.height,
        };
        e.preventDefault();
        e.stopPropagation();
    };

    const loadChatHistory = async () => {
        const available = await chatSessionService.getSessionsByLecture(lectureId);
        const local = available.filter(session => session.lectureId === lectureId);
        setSessions(local);
        setCurrentSession(local[0] ?? null);
        setMessages(local[0]?.messages ?? []);
    };

    const createNewSession = async () => {
        if (!ready || busy.current) return;
        busy.current = true;
        setIsLoading(true);
        try {
            const session = await chatSessionService.createSession(lectureId);
            setCurrentSession(session);
            setMessages([]);
            setSessions(prev => [session, ...prev]);
            setShowSessions(false);
            setError('');
        } catch (err) {
            setError('建立對話失敗：' + String(err));
        } finally {
            busy.current = false;
            setIsLoading(false);
        }
    };

    const switchSession = (session: ChatSession) => {
        if (busy.current || session.lectureId !== lectureId) return;
        setCurrentSession(session);
        setMessages(session.messages);
        setInput('');
        setError('');
        setShowSessions(false);
    };

    const deleteSession = async (sessionId: string) => {
        if (busy.current) return;
        busy.current = true;
        setIsLoading(true);
        try {
            await chatSessionService.deleteSession(sessionId);
            setSessions(prev => prev.filter(s => s.id !== sessionId));
            if (currentSession?.id === sessionId) {
                setCurrentSession(null);
                setMessages([]);
            }
        } catch (err) {
            setError('刪除對話失敗：' + String(err));
        } finally {
            busy.current = false;
            setIsLoading(false);
        }
    };

    const handleSend = async () => {
        const question = input.trim();
        const signal = active.current?.signal;
        if (!question || busy.current || !ready || !signal || signal.aborted) return;
        busy.current = true;
        setIsLoading(true);
        setShowSessions(false);
        setError('');
        const cancelled = () => signal.aborted || owner !== authService.getUserIdSegment();
        const userMessage: ChatMessage = {
            id: crypto.randomUUID(),
            role: 'user',
            content: question,
            timestamp: new Date().toISOString(),
        };

        const assistantId = crypto.randomUUID();
        const assistantBase: ChatMessage = {
            id: assistantId,
            role: 'assistant',
            content: '',
            timestamp: new Date().toISOString(),
        };

        let finalContent = '';
        let finalSources: ChatMessage['sources'] = undefined;

        let savedQuestion = false;
        let savingReply = false;
        try {
            await requireAIContextAccess({ kind: 'lecture', lectureId }, owner);
            if (cancelled()) return;
            const session = currentSession ?? await chatSessionService.createSession(lectureId);
            if (cancelled()) return;
            if (session.lectureId !== lectureId) throw new Error('對話與目前課堂不符。');
            if (!currentSession) {
                setCurrentSession(session);
                setSessions(prev => [session, ...prev]);
            }
            await chatSessionService.addMessage(session.id, userMessage);
            if (cancelled()) return;
            savedQuestion = true;
            setInput('');
            const updated = [...messages, userMessage];
            setMessages([...updated, assistantBase]);
            const updateSession = (turns: ChatMessage[]) => setSessions(prev =>
                prev.map(s => s.id === session.id ? { ...s, messages: turns } : s)
            );
            updateSession(updated);
            const chatHistory = await chatSessionService.getHistoryForLLM(session.id);
            if (cancelled()) return;
            const last = chatHistory[chatHistory.length - 1];
            // The SQL history already includes this turn. RAG appends the
            // question itself, so supply only the preceding history.
            const prior = last?.role === 'user' && last.content === question ? chatHistory.slice(0, -1) : chatHistory;
            const summary = prior.find(m => m.role === 'system')?.content;
            const prompt = '你是一個專業的課程助教，請以繁體中文回答。' + (summary ? '\n' + summary : '');
            const turns = prior.filter(m => m.role === 'user' || m.role === 'assistant') as Array<{ role: 'user' | 'assistant'; content: string }>;

            if (useRAG && hasIndex) {
                console.log(`[AIChatPanel] 使用 RAG 模式 (當前頁:${currentPage || 'N/A'}, 歷史:${chatHistory.length}條)`);
                for await (const ev of ragService.chatStream(question, lectureId, {
                    topK: 5,
                    systemPrompt: prompt,
                    currentPage,
                    chatHistory: turns,
                })) {
                    if (cancelled()) return;
                    if (ev.type === 'sources') {
                        finalSources = ev.sources.map(s => ({
                            text: s.chunk.chunkText.slice(0, 100) + '...',
                            sourceType: s.chunk.sourceType,
                            pageNumber: s.chunk.pageNumber,
                            similarity: s.similarity,
                        }));
                        setMessages(prev => prev.map(m =>
                            m.id === assistantId ? { ...m, sources: finalSources } : m
                        ));
                    } else if (ev.type === 'delta') {
                        finalContent += ev.delta;
                        setMessages(prev => prev.map(m =>
                            m.id === assistantId ? { ...m, content: finalContent } : m
                        ));
                    }
                }
            } else {
                console.log('[AIChatPanel] 使用傳統模式');
                let systemPrompt = prompt;
                if (context?.pdfText || context?.transcriptText) {
                    systemPrompt += '\n\n以下是課程相關內容供參考：\n';
                    if (context.pdfText) {
                        systemPrompt += `\n【課程講義】\n${context.pdfText.slice(0, 3000)}`;
                    }
                    if (context.transcriptText) {
                        systemPrompt += `\n\n【課堂錄音轉錄】\n${context.transcriptText.slice(0, 3000)}`;
                    }
                }

                for await (const delta of llmChatStream([
                    { role: 'system', content: systemPrompt },
                    ...turns,
                    { role: 'user', content: question },
                ], { signal })) {
                    if (cancelled()) return;
                    if (delta) {
                        finalContent += delta;
                        setMessages(prev => prev.map(m =>
                            m.id === assistantId ? { ...m, content: finalContent } : m
                        ));
                    }
                }
            }

            if (cancelled()) return;
            if (!finalContent.trim()) throw new Error('模型沒有回傳文字，請稍後再試。');
            // Read 'chatStream' first because streaming is the default
            // path now. 'chat' fallback covers legacy non-streaming
            // callers. NEVER read 'translate' here -- that's the tiny
            // cross-lingual helper and would underreport the real chat.
            const lastUsage = usageTracker.latest('chatStream') || usageTracker.latest('chat');
            const usage = lastUsage
                ? { inputTokens: lastUsage.inputTokens, outputTokens: lastUsage.outputTokens }
                : undefined;
            const assistantMessage: ChatMessage = {
                ...assistantBase,
                content: finalContent,
                sources: finalSources,
                usage,
            };
            setMessages(prev => prev.map(m => (m.id === assistantId ? assistantMessage : m)));
            updateSession([...updated, assistantMessage]);
            savingReply = true;
            await chatSessionService.addMessage(session.id, assistantMessage);
        } catch (err) {
            if (cancelled()) return;
            const reason = savingReply ? '回答未儲存' : savedQuestion ? '回覆中斷' : '問題未儲存';
            setError(reason + '：' + (err instanceof Error ? err.message : String(err)));
            // Preserve partial text in the current view. Never store
            // transport errors as assistant responses in future prompts.
            if (!finalContent) setMessages(prev => prev.filter(m => m.id !== assistantId));
        } finally {
            busy.current = false;
            setIsLoading(false);
        }
    };

    const handleKeyPress = (e: React.KeyboardEvent) => {
        if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
            e.preventDefault();
            handleSend();
        }
    };

    if (!isOpen) return null;

    // Shell depends on displayMode:
    //   - floating: absolute-positioned, draggable, stateful size/position
    //   - sidebar:  fills parent cell in a grid, docks to right (adds
    //               left border as visual separator from notes view)
    //   - detached: fills the viewport of its own OS window -- no
    //               border chrome since the OS window already has one
    const isFloating = displayMode === 'floating';
    let shellClass: string;
    if (isFloating) {
        shellClass = s.shellFloating;
    } else if (displayMode === 'sidebar') {
        shellClass = s.shellSidebar;
    } else {
        // detached
        shellClass = s.shellDetached;
    }
    const shellStyle = isFloating
        ? {
              left: position.x,
              top: position.y,
              width: isMinimized ? 200 : size.width,
              height: isMinimized ? 48 : size.height,
          }
        : undefined;

    return (
        <div
            ref={panelRef}
            className={shellClass}
            style={shellStyle}
            onMouseDown={isFloating ? handleMouseDown : undefined}
        >
            {/* Header - drag handle only when floating */}
            <div className={`${s.header} ${isFloating ? `drag-handle ${s.headerDrag}` : ''}`}>
                <div className={s.brand}>
                    <span className={s.brandIcon}>
                        <Bot size={13} />
                    </span>
                    <span className={s.brandLabel}>AI 助教</span>
                    <span className={s.brandEyebrow}>RAG</span>
                </div>
                <div className={s.headerActions}>
                    <button
                        disabled={isLoading || !ready}
                        onClick={createNewSession}
                        className={s.iconBtn}
                        title="新對話"
                    >
                        <Plus className="w-3 h-3" />
                    </button>
                    <button
                        disabled={isLoading || !ready}
                        onClick={() => setShowSessions(!showSessions)}
                        className={`${s.iconBtn} ${showSessions ? s.iconBtnActive : ''}`}
                        title="對話歷史"
                    >
                        <History className="w-3 h-3" />
                    </button>
                    {isFloating && (
                        <button
                            onClick={handleResetPosition}
                            aria-label={'\u91cd\u7f6e\u4f4d\u7f6e'}
                            className={s.iconBtn}
                            title={'\u91cd\u7f6e\u4f4d\u7f6e'}
                        >
                            <Maximize2 className="w-3 h-3" />
                        </button>
                    )}
                    {isFloating && (
                        <button
                            onClick={() => setIsMinimized(!isMinimized)}
                            className={s.iconBtn}
                            title={isMinimized ? '展開' : '最小化'}
                        >
                            {isMinimized ? <Maximize2 className="w-3 h-3" /> : <Minus className="w-3 h-3" />}
                        </button>
                    )}
                    <button
                        onClick={onClose}
                        className={s.iconBtn}
                        title="關閉"
                    >
                        <X className="w-3 h-3" />
                    </button>
                </div>
            </div>

            {/* 對話歷史列表 */}
            {showSessions && !isMinimized && (
                <div className="absolute top-12 left-0 right-0 bg-white dark:bg-slate-800 border-b border-gray-200 dark:border-gray-700 shadow-lg z-10 max-h-48 overflow-y-auto">
                    {sessions.length === 0 ? (
                        <div className="p-3 text-center text-gray-500 text-xs">尚無對話歷史</div>
                    ) : (
                        sessions.map(session => (
                            <div
                                key={session.id}
                                className={`flex items-center justify-between p-2 hover:bg-gray-50 dark:hover:bg-slate-700/50 cursor-pointer text-sm ${currentSession?.id === session.id ? 'bg-purple-50 dark:bg-purple-900/20' : ''
                                    }`}
                                onClick={() => switchSession(session)}
                            >
                                <div className="truncate flex-1">
                                    <div className="font-medium truncate">{session.title}</div>
                                    <div className="text-xs text-gray-500">
                                        {session.messages.length} 則訊息 · {new Date(session.updatedAt).toLocaleDateString()}
                                    </div>
                                </div>
                                <button
                                    onClick={(e) => { e.stopPropagation(); deleteSession(session.id); }}
                                    className="p-1 hover:bg-red-100 dark:hover:bg-red-900/20 rounded text-gray-400 hover:text-red-500"
                                    title="刪除"
                                >
                                    <Trash2 className="w-3 h-3" />
                                </button>
                            </div>
                        ))
                    )}
                </div>
            )}
            {!isMinimized && (
                <>
                    {/* Messages */}
                    <div className="flex-1 overflow-y-auto p-3 space-y-3">
                        {/* RAG 索引狀態 */}
                        {(
                            <div className="flex items-center justify-between p-2 bg-gray-50 dark:bg-slate-700/50 rounded-lg text-xs">
                                <div className="flex items-center gap-2">
                                    <Database className="w-3 h-3 text-gray-500" />
                                    {hasIndex ? (
                                        <button
                                            onClick={() => setUseRAG(!useRAG)}
                                            className={`flex items-center gap-1 ${useRAG ? 'text-green-600 dark:text-green-400' : 'text-gray-500'}`}
                                            title={useRAG ? '點擊切換到傳統模式' : '點擊切換到 RAG 模式'}
                                        >
                                            <Zap className="w-3 h-3" />
                                            {useRAG ? 'RAG 啟用' : 'RAG 關閉'}
                                        </button>
                                    ) : (
                                        <span className="text-gray-500">尚未建立索引</span>
                                    )}
                                </div>
                                {!isIndexing && (context?.pdfText || context?.transcriptText || context?.pdfData) && (
                                    <button
                                        onClick={() => buildIndex(true)}
                                        className="px-2 py-1 text-xs bg-blue-500 text-white rounded hover:bg-blue-600 transition-colors"
                                    >
                                        {hasIndex ? '重建索引' : '建立索引'}
                                    </button>
                                )}
                                {isIndexing && indexingProgress && (
                                    <span className="text-blue-500 flex items-center gap-1">
                                        <Loader2 className="w-3 h-3 animate-spin" />
                                        {indexingProgress.message}
                                    </span>
                                )}
                            </div>
                        )}

                        {messages.length === 0 && (
                            <div className="text-center text-gray-400 dark:text-gray-500 py-6">
                                <Bot className="w-10 h-10 mx-auto mb-2 opacity-50" />
                                <p className="text-sm">有問題嗎？問問 AI 助教吧！</p>
                            </div>
                        )}

                        {messages.map((msg) => (
                            <div
                                key={msg.id}
                                className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}
                            >
                                <div
                                    className={`max-w-[85%] px-3 py-2 rounded-lg text-sm ${msg.role === 'user'
                                        ? 'bg-blue-500 text-white'
                                        : 'bg-gray-100 dark:bg-slate-700 text-gray-800 dark:text-gray-200'
                                        }`}
                                >
                                    {msg.role === 'user' ? (
                                        <p className="whitespace-pre-wrap">{msg.content}</p>
                                    ) : (
                                        <>
                                            <div className="prose prose-sm dark:prose-invert max-w-none">
                                                <ReactMarkdown
                                                    components={{
                                                        a: ({ node, href, children, ...props }) => {
                                                            if (href && href.startsWith('#page-')) {
                                                                const pageNum = parseInt(href.replace('#page-', ''));
                                                                return (
                                                                    <button
                                                                        onClick={(e) => {
                                                                            e.preventDefault();
                                                                            onNavigateToPage?.(pageNum);
                                                                        }}
                                                                        className="inline-flex items-center gap-0.5 px-1.5 py-0.5 mx-1 text-xs font-medium text-blue-600 bg-blue-50 hover:bg-blue-100 dark:text-blue-400 dark:bg-blue-900/30 dark:hover:bg-blue-900/50 rounded transition-colors align-middle"
                                                                        title={`跳轉到第 ${pageNum} 頁`}
                                                                    >
                                                                        <span className="w-1 h-1 rounded-full bg-blue-600 dark:bg-blue-400"></span>
                                                                        {children}
                                                                    </button>
                                                                );
                                                            }
                                                            return <a href={href} {...props} target="_blank" rel="noopener noreferrer">{children}</a>;
                                                        }
                                                    }}
                                                >
                                                    {msg.content.replace(/\[\[頁碼:(\d+)\]\]/g, '[第 $1 頁](#page-$1)')}
                                                </ReactMarkdown>
                                            </div>
                                            {/* 來源引用連結 */}
                                            {msg.sources && msg.sources.length > 0 && (
                                                <div className="mt-2 pt-2 border-t border-gray-200 dark:border-gray-600">
                                                    <div className="text-xs text-gray-500 dark:text-gray-400 flex flex-wrap gap-1">
                                                        <span>來源:</span>
                                                        {msg.sources.map((source, idx) => (
                                                            source.pageNumber ? (
                                                                <button
                                                                    key={idx}
                                                                    onClick={() => onNavigateToPage?.(source.pageNumber!)}
                                                                    className="px-1.5 py-0.5 bg-blue-100 dark:bg-blue-900/30 text-blue-600 dark:text-blue-400 rounded hover:bg-blue-200 dark:hover:bg-blue-900/50 transition-colors"
                                                                    title={`跳轉到第 ${source.pageNumber} 頁`}
                                                                >
                                                                    第{source.pageNumber}頁
                                                                </button>
                                                            ) : (
                                                                <span key={idx} className="px-1.5 py-0.5 bg-gray-100 dark:bg-gray-700 rounded">
                                                                    {source.sourceType === 'transcript' ? '錄音' : '講義'}
                                                                </span>
                                                            )
                                                        ))}
                                                    </div>
                                                </div>
                                            )}
                                            {msg.usage && (
                                                <div className="mt-1 text-[10px] text-gray-400 dark:text-gray-500">
                                                    in {msg.usage.inputTokens} · out {msg.usage.outputTokens} tokens
                                                </div>
                                            )}
                                        </>
                                    )}
                                </div>
                            </div>
                        ))}

                        {isLoading && (
                            <div className="flex justify-start">
                                <div className="bg-gray-100 dark:bg-slate-700 px-3 py-2 rounded-lg">
                                    <Loader2 className="w-4 h-4 animate-spin text-blue-500" />
                                </div>
                            </div>
                        )}

                        <div ref={messagesEndRef} />
                    </div>

                    {error && <div role="alert" className="p-2 text-sm text-red-600">{error}</div>}
                    {/* Input */}
                    <div className="p-2 border-t border-gray-200 dark:border-gray-700">
                        <div className="flex gap-2">
                            <input
                                type="text"
                                value={input}
                                onChange={(e) => setInput(e.target.value)}
                                onKeyDown={handleKeyPress}
                                placeholder="輸入問題..."
                                disabled={isLoading || !ready}
                                className="flex-1 px-3 py-2 text-sm bg-gray-100 dark:bg-slate-700 border-0 rounded-lg focus:ring-2 focus:ring-blue-500 outline-none disabled:opacity-50"
                            />
                            <button
                                onClick={handleSend}
                                aria-label="送出"
                                disabled={!input.trim() || isLoading || !ready}
                                className="px-3 py-2 bg-blue-500 text-white rounded-lg hover:bg-blue-600 transition-colors disabled:opacity-50"
                            >
                                <Send className="w-4 h-4" />
                            </button>
                        </div>
                    </div>

                    {/* Resize Handle — floating mode only */}
                    {isFloating && (
                        <div
                            className="absolute bottom-0 right-0 w-4 h-4 cursor-se-resize"
                            onMouseDown={handleResizeStart}
                        >
                            <svg className="w-4 h-4 text-gray-400" viewBox="0 0 24 24" fill="currentColor">
                                <path d="M22 22H20V20H22V22ZM22 18H18V22H22V18ZM18 22H14V18H18V22Z" />
                            </svg>
                        </div>
                    )}
                </>
            )}
        </div>
    );
}
