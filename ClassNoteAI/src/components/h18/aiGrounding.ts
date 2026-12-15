import type { Course, Lecture } from '../../types';
import type { SearchResult } from '../../services/embeddingStorageService';
import { ragService } from '../../services/ragService';
import { storageService } from '../../services/storageService';
import { loadUserNotes } from './userNotesStore';

interface Source {
    label: string;
    text: string;
}

export interface Citation {
    number: number;
    label: string;
    excerpt?: string;
}

interface Grounding {
    sources: Source[];
    notice?: string;
}

export function asksForNotes(text: string) {
    // Mentioning notes in a prohibition does not grant access to them.
    const declined = /不要|不(?:必|用|需|想|能|希望|願意|准|允許|參考)|無需|別|勿|忽略|排除|禁止/;
    if (declined.test(text) || /\b(?:don['’]t|not|ignore|exclude|without|never|avoid)\b/i.test(text)) return false;
    return /(?:我的|自己的|手寫|手打|個人)(?:課程|課堂|上課)?筆記|我(?:有|曾)?寫(?:的|下的).*筆記/.test(text) ||
        /\b(?:my|handwritten|personal|typed) (?:lecture |class |own )?notes?\b/i.test(text);
}

export function shortFollowUp(text: string) {
    if (text.length > 60) return false;
    // Do not carry the previous topic into an independent "Why is X ...?".
    return /^(?:那|這[些個樣兩]|它|其[中餘]|前者|後者|怎麼說|再說|再舉|繼續|還有|能否舉例|可以舉例)/.test(text) ||
        /(?:呢|是指什麼|^為什麼)[？?]?$/.test(text) ||
        /^(?:and|what about|how about|how so|tell me more|continue|give (?:me )?an example)\b/i.test(text) ||
        /\b(?:those|them|it|the (?:first|second|third) one)\b|^(?:why|explain that)\??$/i.test(text);
}

const sourceMarker = /(?:\[|【)\s*(?:來源|source)\s*[:：]?\s*(\d+)\s*(?:\]|】)/gi;

export function stripMarkers(text: string) {
    return text.replace(sourceMarker, '').trim();
}

/** Numbers refer to this answer's prompt only. Never inherit a prior reference. */
export function resolveCitations(answer: string, sources: Source[], personal: boolean) {
    const references = new Map<number, Citation>();
    const uncertain = (part: string) => /資料不足|無法(?:確認|判斷|得知|確定|回答)|(?:沒有|未)(?:提及|提供|說明)/.test(part) ||
        /insufficient (?:information|evidence|data)|cannot (?:confirm|determine|answer)|not (?:mentioned|provided|contain)/i.test(part);
    // A missing detail at the end of a comparison should not erase the
    // references in earlier sentences. Markers after punctuation belong
    // to the preceding claim, even if separated by a line break.
    let unanswered = true;
    let canCite = false;
    const text = answer.split(/(?<=[。！？\n])|(?<=[.!?])(?=\s)/).map(part => {
        let start = 0;
        const readClaim = (claim: string) => {
            if (!/[\p{L}\p{N}]/u.test(claim)) return;
            canCite = !uncertain(claim);
            if (canCite) unanswered = false;
        };
        const sentence = part.replace(sourceMarker, (marker, raw: string, offset: number) => {
            readClaim(part.slice(start, offset));
            start = offset + marker.length;
            const number = Number(raw);
            const source = sources[number - 1];
            if (!source || !canCite) return '';
            // Bound history size and avoid copying personal notes to a second store.
            const excerpt = personal ? undefined : source.text.length > 640 ? source.text.slice(0, 640) + '…' : source.text;
            references.set(number, { number, label: source.label, excerpt });
            return '[來源 ' + number + ']';
        });
        readClaim(part.slice(start));
        return sentence;
    }).join('').trim();
    return { text, citations: [...references.values()], unanswered };
}

function time(sec?: number): string {
    if (sec == null || !Number.isFinite(sec) || sec < 0) return '';
    const whole = Math.floor(sec);
    return String(Math.floor(whole / 60)).padStart(2, '0') + ':' + String(whole % 60).padStart(2, '0');
}

function name(lecture: Lecture) {
    return (lecture.title?.trim() || lecture.id).slice(0, 150);
}

async function captions(id: string) {
    const rows = (await storageService.getSubtitles(id).catch(() => []))
        .filter(s => s.lecture_id === id).sort((a, b) => a.timestamp - b.timestamp);
    const first = rows[0]?.timestamp;
    // Legacy recordings used either absolute milliseconds or seconds.
    return rows.map(s => ({
        sec: first >= 1e12 ? (s.timestamp - first) / 1000 : first >= 1e9 ? s.timestamp - first : s.timestamp,
        text: (s.text_en || s.text_zh || '').trim(),
    })).filter(s => s.text);
}

// Embedding positions are character offsets, not seconds. Only attach a
// timestamp when the indexed text has a single exact match in saved speech.
function matchTime(text: string, rows: Awaited<ReturnType<typeof captions>>) {
    const lines = rows.map(row => row.text.replace(/\s+/g, ' '));
    const transcript = lines.join(' ');
    const needle = text.trim().replace(/\s+/g, ' ');
    const at = transcript.indexOf(needle);
    if (at < 0 || at !== transcript.lastIndexOf(needle)) return '';
    let offset = 0;
    for (let i = 0; i < lines.length; i++) {
        offset += lines[i].length + 1;
        if (at < offset) return time(rows[i].sec);
    }
    return '';
}

async function indexedSources(chunks: SearchResult[], lectures: Lecture[]): Promise<Source[]> {
    const allowed = new Map(lectures.map(l => [l.id, l]));
    const loaded = new Map<string, Awaited<ReturnType<typeof captions>>>();
    const sources: Source[] = [];
    for (const { chunk } of chunks) {
        const lecture = allowed.get(chunk.lectureId);
        const text = chunk.chunkText.trim();
        if (!lecture || !text) continue;
        let location: string;
        if (chunk.sourceType === 'pdf') {
            const page = chunk.pageNumber;
            location = page && Number.isInteger(page) && page > 0 ? '講義第 ' + page + ' 頁' : '講義';
        } else {
            if (!loaded.has(lecture.id)) loaded.set(lecture.id, await captions(lecture.id));
            location = ('逐字稿 ' + matchTime(text, loaded.get(lecture.id)!)).trim();
        }
        sources.push({ label: name(lecture) + ' · ' + location, text });
    }
    return sources;
}

function append(sources: Source[], label: string, text: string | undefined, limit: number) {
    text = text?.trim();
    if (!text) return;
    let content = text.slice(0, limit);
    if (text.length > limit) {
        const type = label.includes('逐字稿') ? '逐字稿' : label;
        content += '\n（注意：' + type + '已截斷至前 ' + limit + ' 字 / 共 ' + text.length + ' 字。請說明只看到前段內容。）';
    }
    sources.push({ label, text: content });
}

async function lectureSources(lecture: Lecture, mode: 'live' | 'brief' | 'full'): Promise<Source[]> {
    const { recordingSessionService } = await import('../../services/recordingSessionService');
    const state = recordingSessionService.getState();
    const live = (state.status === 'recording' || state.status === 'paused') &&
        state.lectureId === lecture.id && state.courseId === lecture.course_id;
    if (mode === 'live' && !live) return [];
    const saved = mode === 'live' ? null : await storageService.getNote(lecture.id).catch(() => null);
    const note = saved?.lecture_id === lecture.id && !saved.is_deleted ? saved : null;
    const brief = mode === 'brief';
    const sources: Source[] = [];
    const prefix = name(lecture) + ' · ';
    if (note?.summary?.trim() !== lecture.title?.trim()) {
        append(sources, prefix + '課程摘要', note?.summary, brief ? 2000 : 8000);
    }
    const sections = note?.sections?.filter(s => s.content?.trim())
        .map(s => [time(s.timestamp), s.title, s.content].filter(Boolean).join(' ')).join('\n');
    append(sources, prefix + '章節', sections, brief ? 1000 : 4000);

    // The newest speech only exists in the recorder until Stop flushes it.
    let rows: { sec: number; text: string }[] = [];
    if (live && (state.segments.length || state.currentText)) {
        rows = state.segments.filter(s => s.lectureId === lecture.id && s.endMs >= (state.elapsed - 60) * 1000)
            .map(s => ({ sec: s.startMs / 1000, text: s.textEn || s.textZh || '' }));
        if (state.currentText) rows.push({ sec: NaN, text: state.currentText });
    } else if (note || live || lecture.status === 'completed') {
        rows = await captions(lecture.id);
        if (live) rows = rows.filter(s => s.sec >= state.elapsed - 60);
    }
    rows = rows.filter(row => row.text.trim());
    const text = rows.map(row => [time(row.sec), row.text].filter(Boolean).join(' ')).join('\n');
    const start = time(rows[0]?.sec);
    const location = [live ? '最近 60 秒（進行中）' : '逐字稿', start && start + ' 起'].filter(Boolean).join(' ');
    append(sources, prefix + location, text, brief ? 3500 : 30000);
    return sources;
}

export async function groundQuestion(
    course: Course,
    lecture: Lecture | null,
    query: string,
    personal: boolean,
    valid: () => boolean,
): Promise<Grounding> {
    const lectures = lecture ? [lecture] : (await storageService.listLectures())
        .filter(l => !l.is_deleted && l.course_id === course.id)
        .sort((a, b) => Date.parse(b.date || b.created_at) - Date.parse(a.date || a.created_at));
    const sources: Source[] = [];
    if (!valid()) return { sources };
    if (personal) {
        for (const item of lectures) {
            append(sources, name(item) + ' · 我的筆記', loadUserNotes(item.id), lecture ? 8000 : 3000);
            if (sources.length === 3) break;
        }
        return { sources, notice: !lecture && sources.length === 3 ? '僅參考最近三堂有個人筆記的課堂。' : undefined };
    }

    let failed = false;
    try {
        const result = lecture
            ? await ragService.retrieveContext(query, lecture.id, 5)
            : await ragService.retrieveCourseContext(query, course.id, 5);
        if (valid()) sources.push(...await indexedSources(result.chunks, lectures));
    } catch (err) {
        failed = true;
        console.warn('[useAIHistory] retrieval unavailable', err);
    }
    if (!valid()) return { sources: [] };
    const matched = sources.length > 0;
    if (lecture) {
        sources.push(...await lectureSources(lecture, matched ? 'live' : 'full'));
    } else if (!matched) {
        for (const item of lectures.filter(l => l.status !== 'draft').slice(0, 3)) {
            if (!valid()) return { sources: [] };
            sources.push(...await lectureSources(item, 'brief'));
        }
        // Keep private feed URLs and account details out of the prompt.
        const syllabus = course.syllabus_info;
        const details = [course.description, syllabus?.overview, ...(syllabus?.schedule ?? [])]
            .filter(text => text?.trim() && text.trim() !== course.title?.trim()).join('\n');
        append(sources, course.title + ' · 課程大綱', details, 2500);
    }
    if (matched) return { sources };
    const reason = failed ? '索引檢索失敗' : '未找到相符的索引';
    const fallback = lecture ? '改用課堂資料節錄' : '改用最近三堂課或課程大綱的節錄';
    return { sources, notice: reason + (sources.length ? '，' + fallback : '') + '。' };
}
