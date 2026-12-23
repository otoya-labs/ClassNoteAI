/**
 * Global search index — courses + lectures + actions.
 *
 * 對應 docs/design/h18-deep/h18-nav-pages.jsx SearchOverlay (L27+) 的
 * allItems 邏輯，但用真實 storageService 資料填，不是 V3_COURSES mock。
 *
 * Reminder / Concept 類別暫時不索引（reminders 沒 schema、concept
 * extraction 沒做） — 留白。
 *
 * Index 在第一次 `search()` 時懶建構，之後監聽
 * 課程、課堂、個人筆記與帳號變更以重建索引。
 */

import MiniSearch from 'minisearch';
import type { SearchResult } from 'minisearch';
import type { ActionId } from './__contracts__/keymapService.contract';
import { storageService } from './storageService';
import { authService } from './authService';
import { loadUserNotes } from '../components/h18/userNotesStore';
import { calendarDate } from '../utils/calendarDate';

export type SearchItemKind = 'COURSE' | 'NOTE' | 'ACTION';

export interface SearchItem {
    /** Unique id used by minisearch */
    id: string;
    kind: SearchItemKind;
    /** Display group label */
    group: string;
    /** Display label (line 1) */
    label: string;
    /** Display sub-label (line 2) */
    sub: string;
    /** Resolve the current binding at render time, even for cached results. */
    shortcutAction?: ActionId;
    /** Indexed text (combined) */
    indexText: string;
    /** courseId if this is a course or course-scoped note */
    courseId?: string;
    /** lectureId for note kind */
    lectureId?: string;
    /** 逐字稿裡命中的那一句（只在搜尋結果上有，索引內不存） */
    snippet?: string;
    /** snippet 那一句在錄音中的秒數 */
    snippetTime?: number;
    /** Action id for kind=ACTION */
    action?:
        | 'home'
        | 'add-course'
        | 'open-ai'
        | 'open-settings'
        | 'start-recording';
}

class GlobalSearchService {
    private mini = new MiniSearch<SearchItem>({
        idField: 'id',
        fields: ['indexText', 'label', 'sub'],
        // A lecture's sub-line repeats its course name for display. Don't index
        // it: otherwise searching the course name lists every lecture in the
        // course, including empty ones, under the one that really matched.
        extractField: (doc, fieldName) =>
            fieldName === 'sub' && doc.kind === 'NOTE'
                ? ''
                : (doc as unknown as Record<string, string>)[fieldName],
        storeFields: [
            'kind',
            'group',
            'label',
            'sub',
            'shortcutAction',
            'courseId',
            'lectureId',
            'action',
        ],
        searchOptions: {
            prefix: true,
            fuzzy: 0.18,
            boost: { label: 2, indexText: 1, sub: 0.8 },
        },
    });

    private items: SearchItem[] = [];
    /** lectureId → 逐字稿各句（原文＋譯文），用來在結果上顯示命中的那一句 */
    private transcripts = new Map<string, TranscriptLine[]>();
    private built = false;
    private buildingPromise: Promise<void> | null = null;
    private generation = 0;

    constructor() {
        if (typeof window !== 'undefined') {
            const invalidate = () => this.invalidate();
            window.addEventListener('classnote-courses-changed', invalidate);
            window.addEventListener('classnote-search-changed', invalidate);
            window.addEventListener('classnote-h18-user-notes-changed', invalidate);
            authService.subscribe(invalidate);
        }
    }

    invalidate() {
        this.generation++;
        this.items = [];
        this.transcripts.clear();
        this.mini.removeAll();
        this.built = false;
        this.buildingPromise = null;
    }

    private async build(): Promise<void> {
        if (this.built) return;
        if (this.buildingPromise) return this.buildingPromise;

        const generation = this.generation;
        this.buildingPromise = (async () => {
            try {
                const [allCourses, allLectures] = await Promise.all([
                    storageService.listCourses().catch(() => []),
                    storageService.listLectures().catch(() => []),
                ]);
                if (generation !== this.generation) return;

                // cp75.23 — Finding 8.1: filter out soft-deleted courses
                // before indexing, and propagate the filter to lectures so
                // children of trashed courses don't leak into search. Backend
                // already filters lecture-level `is_deleted=true`, but the
                // parent-course check is purely client-side.
                const courses = allCourses.filter((c) => !c.is_deleted);
                const liveCourseIds = new Set(courses.map((c) => c.id));
                const lectures = allLectures.filter(
                    (lec) => !lec.is_deleted && liveCourseIds.has(lec.course_id),
                );

                const items: SearchItem[] = [];

                // Courses
                for (const c of courses) {
                    items.push({
                        id: `course:${c.id}`,
                        kind: 'COURSE',
                        group: '課程',
                        label: c.title,
                        sub: [
                            c.syllabus_info?.instructor,
                            c.syllabus_info?.time,
                            c.keywords ? `關鍵字：${c.keywords}` : null,
                        ]
                            .filter(Boolean)
                            .join(' · ') || '本機課程',
                        indexText: [
                            c.title,
                            c.description,
                            c.keywords,
                            c.syllabus_info?.instructor,
                            c.syllabus_info?.location,
                            (c.syllabus_info?.schedule || []).join(' '),
                        ]
                            .filter(Boolean)
                            .join(' '),
                        courseId: c.id,
                    });
                }

                // 逐字稿：課堂上講過的話也要搜得到（原文與譯文）。
                const transcriptLists = await Promise.all(
                    lectures.map((lec) => loadTranscript(lec.id)),
                );
                if (generation !== this.generation) return;
                const transcripts = new Map<string, TranscriptLine[]>();
                lectures.forEach((lec, i) => {
                    if (transcriptLists[i].length > 0) transcripts.set(lec.id, transcriptLists[i]);
                });

                // Lectures (notes)
                const courseById = new Map(courses.map((c) => [c.id, c]));
                for (const lec of lectures) {
                    const c = courseById.get(lec.course_id);
                    if (!c) continue; // orphan
                    items.push({
                        id: `lec:${lec.id}`,
                        kind: 'NOTE',
                        group: '課堂',
                        label: lec.title,
                        sub: [
                            c.title,
                            lec.duration <= 0 ? null : lec.duration < 60
                                ? `${lec.duration}s` : `${Math.round(lec.duration / 60)}m`,
                            shortDate(lec.date),
                        ]
                            .filter(Boolean)
                            .join(' · '),
                        indexText: [
                            lec.title,
                            lec.keywords,
                            loadUserNotes(lec.id),
                            (transcripts.get(lec.id) ?? [])
                                .map((line) => `${line.en} ${line.zh}`)
                                .join(' '),
                        ]
                            .filter(Boolean)
                            .join(' '),
                        courseId: lec.course_id,
                        lectureId: lec.id,
                    });
                }

                // Static actions
                items.push(
                    {
                        id: 'action:home',
                        kind: 'ACTION',
                        group: '動作',
                        label: '回到首頁',
                        sub: '今日 / 行事曆 / Inbox',
                        shortcutAction: 'goHome',
                        indexText: 'home 首頁 home',
                        action: 'home',
                    },
                    {
                        id: 'action:add-course',
                        kind: 'ACTION',
                        group: '動作',
                        label: '新增課程',
                        sub: '從 PDF 大綱、貼文字、URL 啟動 AI',
                        shortcutAction: 'newCourse',
                        indexText: '新增 課程 add course new',
                        action: 'add-course',
                    },
                    {
                        id: 'action:open-ai',
                        kind: 'ACTION',
                        group: '動作',
                        label: '開啟 AI 助教',
                        sub: '全螢幕對話',
                        indexText: 'ai 助教 assistant',
                        action: 'open-ai',
                    },
                    {
                        id: 'action:open-settings',
                        kind: 'ACTION',
                        group: '動作',
                        label: '設定',
                        sub: '個人 / 轉錄 / 翻譯 / 雲端 / 介面 / 音訊 / 資料',
                        shortcutAction: 'goProfile',
                        indexText: '設定 settings profile',
                        action: 'open-settings',
                    },
                );

                this.items = items;
                this.transcripts = transcripts;
                this.mini.removeAll();
                this.mini.addAll(items);
                this.built = true;
            } catch (err) {
                console.error('[globalSearchService] build failed:', err);
                this.built = true; // avoid hot loop
            } finally {
                if (generation === this.generation) this.buildingPromise = null;
            }
        })();

        return this.buildingPromise;
    }

    /** Returns initial picks for empty query — recent lectures + actions. */
    async empty(): Promise<SearchItem[]> {
        await this.build();
        const lectures = this.items.filter((i) => i.kind === 'NOTE').slice(0, 6);
        const actions = this.items.filter((i) => i.kind === 'ACTION');
        return [...lectures, ...actions];
    }

    async search(query: string): Promise<SearchItem[]> {
        await this.build();
        const q = query.trim();
        if (!q) return this.empty();

        const hits: (SearchResult & SearchItem)[] = this.mini.search(q) as (
            SearchResult & SearchItem
        )[];
        // MiniSearch splits on whitespace. A phrase in the middle of a
        // Chinese sentence may have neither a word boundary nor a prefix.
        const ids = new Set(hits.map(h => h.id));
        const matches: SearchItem[] = [...hits];
        if (matches.length < 24 && /\p{Script=Han}/u.test(q)) {
            const lower = q.toLowerCase();
            for (const item of this.items) {
                if (!ids.has(item.id) && item.indexText.toLowerCase().includes(lower)) matches.push(item);
                if (matches.length === 24) break;
            }
        }
        return matches.slice(0, 24).map((h) => ({
            ...(h.lectureId ? findSnippet(this.transcripts.get(h.lectureId), q) : {}),
            id: h.id,
            kind: h.kind,
            group: h.group,
            label: h.label,
            sub: h.sub,
            shortcutAction: h.shortcutAction,
            indexText: '',
            courseId: h.courseId,
            lectureId: h.lectureId,
            action: h.action,
        }));
    }
}

function shortDate(iso?: string): string {
    if (!iso) return '';
    try {
        const d = calendarDate(iso);
        return `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
    } catch {
        return '';
    }
}

export const globalSearchService = new GlobalSearchService();

interface TranscriptLine {
    /** 秒 */
    t: number;
    en: string;
    zh: string;
}

async function loadTranscript(lectureId: string): Promise<TranscriptLine[]> {
    try {
        const subs = (await storageService.getSubtitles?.(lectureId)) ?? [];
        return subs
            .map((sub) => ({
                t: sub.timestamp,
                en: sub.fine_text || sub.text_en || '',
                zh: sub.fine_translation || sub.text_zh || '',
            }))
            .filter((line) => line.en || line.zh)
            .sort((a, b) => a.t - b.t);
    } catch {
        return [];
    }
}

const SNIPPET_MAX = 72;

/**
 * 找出逐字稿裡第一句含查詢字串的句子；整句沒有就退而找含任一查詢詞的句子。
 * 回傳以命中處為中心裁過的片段，讓使用者看得出為什麼這堂課會出現在結果裡。
 */
function findSnippet(
    lines: TranscriptLine[] | undefined,
    query: string,
): { snippet?: string; snippetTime?: number } {
    if (!lines || lines.length === 0) return {};
    const phrase = query.toLowerCase();
    const terms = phrase.split(/\s+/).filter((term) => term.length >= 2);

    const locate = (needles: string[]) => {
        for (const line of lines) {
            for (const text of [line.en, line.zh]) {
                const lower = text.toLowerCase();
                for (const needle of needles) {
                    const at = lower.indexOf(needle);
                    if (at >= 0) return { line, text, at, len: needle.length };
                }
            }
        }
        return null;
    };

    const hit = locate([phrase]) ?? (terms.length > 1 ? locate(terms) : null);
    if (!hit) return {};

    let start = Math.max(0, hit.at - Math.floor((SNIPPET_MAX - hit.len) / 2));
    const end = Math.min(hit.text.length, start + SNIPPET_MAX);
    start = Math.max(0, end - SNIPPET_MAX);
    const snippet =
        (start > 0 ? '…' : '') + hit.text.slice(start, end).trim() + (end < hit.text.length ? '…' : '');
    return { snippet, snippetTime: hit.line.t };
}
