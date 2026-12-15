import { open, save } from '@tauri-apps/plugin-dialog';
import { readTextFile, writeTextFile } from '@tauri-apps/plugin-fs';
import { loadUserNotes, saveUserNotes } from '../components/h18/userNotesStore';
import { authService } from './authService';
import { storageService } from './storageService';

const FORMAT = 'ClassNoteAI.lectures';
const filters = [{ name: 'ClassNoteAI JSON', extensions: ['json'] }];

function check(ok: unknown): asserts ok {
    if (!ok) throw new Error('課堂備份格式不正確，請選擇 ClassNoteAI 匯出的 JSON 檔案。');
}

function record(value: unknown): Record<string, unknown> {
    check(value && typeof value === 'object' && !Array.isArray(value));
    return value as Record<string, unknown>;
}

function list<T>(value: unknown, parse: (row: Record<string, unknown>) => T): T[] {
    check(Array.isArray(value));
    return value.map(item => parse(record(item)));
}

function text(value: unknown): string {
    check(typeof value === 'string');
    return value;
}

function optional(value: unknown) {
    return value == null ? undefined : text(value);
}

function date(value: unknown) {
    const iso = text(value);
    check(/^\d{4}-\d{2}-\d{2}(?:T|$)/.test(iso) && Number.isFinite(Date.parse(iso)));
    return iso;
}

function seconds(value: unknown) {
    check(typeof value === 'number' && Number.isFinite(value) && value >= 0);
    return value;
}

// Both directions use the same field allowlist. Never serialize or persist
// arbitrary database/file objects, including nested syllabus and note data.
function syllabus(value: unknown) {
    if (value == null) return undefined;
    const s = record(value);
    if (s.schedule != null) check(Array.isArray(s.schedule));
    return {
        topic: optional(s.topic), overview: optional(s.overview),
        time: optional(s.time), location: optional(s.location), instructor: optional(s.instructor),
        start_date: optional(s.start_date), end_date: optional(s.end_date),
        schedule: s.schedule?.map(text),
        grading: s.grading == null ? undefined : list(s.grading, g => ({
            item: text(g.item), percentage: text(g.percentage),
        })),
    };
}

function note(value: unknown) {
    if (value == null) return undefined;
    const n = record(value);
    return {
        title: text(n.title), summary: optional(n.summary), generated_at: date(n.generated_at),
        sections: list(n.sections, section => {
            if (section.bullets != null) check(Array.isArray(section.bullets));
            return {
                title: text(section.title), content: text(section.content),
                timestamp: seconds(section.timestamp), bullets: section.bullets?.map(text),
            };
        }),
        qa_records: list(n.qa_records, qa => ({
            question: text(qa.question), answer: text(qa.answer), timestamp: seconds(qa.timestamp),
        })),
    };
}

function caption(row: Record<string, unknown>) {
    const type = row.type;
    check(type === 'rough' || type === 'fine');
    return {
        type, timestamp: seconds(row.timestamp), created_at: date(row.created_at),
        text_en: text(row.text_en), text_zh: optional(row.text_zh),
        fine_text: optional(row.fine_text), fine_translation: optional(row.fine_translation),
    } as const;
}

function courseFields(row: Record<string, unknown>) {
    const title = text(row.title);
    check(title.trim());
    return {
        title, keywords: optional(row.keywords), created_at: date(row.created_at),
        updated_at: date(row.updated_at ?? row.created_at),
    };
}

function parseCourse(row: Record<string, unknown>) {
    return {
        ...courseFields(row), description: optional(row.description), syllabus_info: syllabus(row.syllabus_info),
        lectures: list(row.lectures, lecture => {
            const duration = seconds(lecture.duration);
            check(Number.isSafeInteger(duration));
            return {
                ...courseFields(lecture), date: date(lecture.date), duration,
                typedNotes: text(lecture.typedNotes), note: note(lecture.note),
                subtitles: list(lecture.subtitles, caption),
            };
        }),
    };
}

function ensureAccount(owner: string) {
    if (authService.getUserIdSegment() !== owner) throw new Error('帳號已切換，作業已停止。');
}

export async function exportLectureArchive(): Promise<boolean> {
    const owner = authService.getUserIdSegment();
    const path = await save({ filters, defaultPath: 'ClassNoteAI-lectures.json' });
    if (!path) return false;
    ensureAccount(owner);
    const [courses, lectures] = await Promise.all([storageService.listCourses(), storageService.listLectures()]);
    const exported = [];
    for (const course of courses) {
        if (course.is_deleted || course.user_id !== owner) continue;
        const children = [];
        for (const lecture of lectures) {
            if (lecture.is_deleted || lecture.course_id !== course.id) continue;
            ensureAccount(owner);
            const [summary, subtitles] = await Promise.all([
                storageService.getNote(lecture.id), storageService.getSubtitles(lecture.id),
            ]);
            ensureAccount(owner);
            children.push({
                ...lecture, typedNotes: loadUserNotes(lecture.id),
                note: summary?.lecture_id === lecture.id && !summary.is_deleted ? summary : undefined,
                subtitles: subtitles.filter(s => s.lecture_id === lecture.id),
            });
        }
        exported.push(parseCourse({ ...course, lectures: children }));
    }
    ensureAccount(owner);
    await writeTextFile(path, JSON.stringify({
        format: FORMAT, version: 1, exported_at: new Date().toISOString(), courses: exported,
    }, null, 2));
    return true;
}

export async function importLectureArchive(): Promise<number | null> {
    const owner = authService.getUserIdSegment();
    const path = await open({ filters, multiple: false, directory: false });
    if (!path) return null;
    const raw = await readTextFile(path);
    let data: unknown;
    try {
        data = JSON.parse(raw);
    } catch {
        throw new Error('無法解析 JSON，請確認檔案完整。');
    }
    const archive = record(data);
    check(archive.format === FORMAT && archive.version === 1);
    // Finish validating every nested row before the first write.
    const courses = list(archive.courses, parseCourse);
    let imported = 0;
    try {
        for (const { lectures, ...course } of courses) {
            ensureAccount(owner);
            const courseId = crypto.randomUUID();
            await storageService.saveCourse({ ...course, id: courseId, user_id: owner });
            for (const { typedNotes, note, subtitles, ...lecture } of lectures) {
                ensureAccount(owner);
                const id = crypto.randomUUID();
                await storageService.saveLecture({ ...lecture, id, course_id: courseId, status: 'completed' });
                if (subtitles.length) {
                    ensureAccount(owner);
                    await storageService.saveSubtitles(subtitles.map(s => ({
                        ...s, id: crypto.randomUUID(), lecture_id: id, source: 'imported',
                    })));
                }
                if (note) {
                    ensureAccount(owner);
                    await storageService.saveNote({ ...note, lecture_id: id });
                }
                if (typedNotes) {
                    ensureAccount(owner);
                    saveUserNotes(id, typedNotes);
                    if (loadUserNotes(id) !== typedNotes) throw new Error('筆記儲存空間不足。');
                }
                imported++;
            }
        }
    } catch (error) {
        throw new Error(`匯入中斷，已完成 ${imported} 堂。部分資料可能已寫入。${error instanceof Error ? error.message : String(error)}`);
    } finally {
        window.dispatchEvent(new CustomEvent('classnote-courses-changed'));
    }
    return imported;
}
