import { beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { open, save } from '@tauri-apps/plugin-dialog';
import { readTextFile, writeTextFile } from '@tauri-apps/plugin-fs';
import { setMockInvokeResult } from '../../test/setup';
import { loadUserNotes, saveUserNotes } from '../../components/h18/userNotesStore';
import { authService } from '../authService';
import { exportLectureArchive, importLectureArchive } from '../lectureArchive';

const path = 'D:/fixtures/ClassNoteAI.json';
const stamp = '2026-12-15T10:25:00Z';
const course = {
    id: 'old-course', user_id: 'owner-one', title: '網路', created_at: stamp,
    canvas_course_id: 'other-service', syllabus_info: {
        time: 'Mon 09:00-10:30', schedule: ['Routing'], canvas_announcements_rss: 'https://example.test/private',
        _classnote_raw_description: 'private agent input', grading: [{ item: 'quiz', percentage: '20%' }],
    },
};
const lecture = {
    id: 'old-lecture', course_id: 'old-course', title: '路由', date: '2026-12-15', duration: 73,
    created_at: stamp, updated_at: stamp, status: 'recording', audio_path: 'D:/private.wav',
    pdf_path: '/private.pdf', video_path: '/private.mp4', audio_hash: 'other-service',
};
const caption = {
    id: 'old-caption', lecture_id: lecture.id, type: 'fine', text_en: 'Router', fine_translation: '路由器',
    timestamp: 4.5, created_at: stamp,
};
const note = {
    lecture_id: lecture.id, title: '重點', generated_at: stamp,
    content: JSON.stringify({
        summary: '網路封包', sections: [{ title: '一', content: '路由表', timestamp: 2, apiKey: 'private' }],
        qa_records: [{ question: 'Q', answer: 'A', timestamp: 3 }],
    }),
};

beforeEach(async () => {
    await authService.setCurrentUser(course.user_id);
    saveUserNotes(lecture.id, '手打筆記 📝');
    setMockInvokeResult('list_courses', [
        course, { ...course, id: 'x', title: 'private course', user_id: 'someone-else' },
        { ...course, id: 'y', title: 'trashed', is_deleted: true },
    ]);
    setMockInvokeResult('list_lectures', [
        lecture, { ...lecture, title: 'trashed', is_deleted: true },
        { ...lecture, course_id: 'x', title: 'private lecture' },
    ]);
    setMockInvokeResult('get_subtitles', [caption, { ...caption, lecture_id: 'x', text_en: 'private' }]);
    setMockInvokeResult('get_note', note);
});

async function exportJson() {
    vi.mocked(save).mockResolvedValueOnce(path);
    expect(await exportLectureArchive()).toBe(true);
    const [file, raw] = vi.mocked(writeTextFile).mock.calls[0];
    expect(file).toBe(path);
    return raw;
}

function selectImport(raw: string) {
    vi.mocked(open).mockResolvedValueOnce(path);
    vi.mocked(readTextFile).mockResolvedValueOnce(raw);
}

it('exports only live, owned text data without paths, identities, integrations or arbitrary properties', async () => {
    const json = await exportJson();
    expect(json).not.toMatch(/private|trashed|owner-one|other-service|old-|apiKey|settings|_path|user_id|canvas_/);
    const data = JSON.parse(json);
    expect(data.courses).toHaveLength(1);
    expect(data.courses[0].syllabus_info.schedule).toEqual(['Routing']);
    expect(data.courses[0].lectures).toHaveLength(1);
    expect(data.courses[0].lectures[0]).toMatchObject({
        typedNotes: '手打筆記 📝', date: '2026-12-15', duration: 73,
        note: { summary: '網路封包', sections: [{ content: '路由表' }], qa_records: [{ question: 'Q' }] },
        subtitles: [{ timestamp: 4.5, fine_translation: '路由器' }],
    });
    expect(invoke).not.toHaveBeenCalledWith('get_all_settings');
});

it('imports copies with new linked IDs, restores typed notes and strips injected metadata', async () => {
    const data = JSON.parse(await exportJson());
    const entry = data.courses[0].lectures[0];
    data.settings = { apiKey: 'injected' };
    data.courses[0].user_id = 'injected';
    data.courses[0].syllabus_info.canvas_announcements_rss = 'injected';
    Object.assign(entry, { id: 'injected', course_id: 'injected', video_path: 'injected', status: 'recording' });
    Object.assign(entry.subtitles[0], { id: 'injected', lecture_id: 'injected' });
    entry.note.sections[0].url = 'injected';
    await authService.setCurrentUser('owner-two');
    setMockInvokeResult('get_lecture', lecture); // saveNote checks for a non-null row
    const invalidate = vi.fn();
    window.addEventListener('classnote-search-changed', invalidate, { once: true });
    for (let i = 0; i < 2; i++) {
        selectImport(JSON.stringify(data));
        expect(await importLectureArchive()).toBe(1);
    }
    const writes = vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd.startsWith('save_'));
    expect(JSON.stringify(writes)).not.toMatch(/injected|old-|owner-one|private/);
    expect(writes).toHaveLength(8);
    const ids = new Set<string>();
    for (const offset of [0, 4]) {
        const { course: saved } = writes[offset][1] as { course: typeof course };
        const { lecture: lesson } = writes[offset + 1][1] as { lecture: typeof lecture };
        const { subtitles } = writes[offset + 2][1] as { subtitles: typeof caption[] };
        const { note: restored } = writes[offset + 3][1] as { note: typeof note };
        expect(saved.user_id).toBe('owner-two');
        expect(lesson).toMatchObject({ course_id: saved.id, status: 'completed', duration: 73 });
        expect(subtitles[0]).toMatchObject({ lecture_id: lesson.id, timestamp: 4.5, text_en: 'Router' });
        expect(restored.lecture_id).toBe(lesson.id);
        expect(JSON.parse(restored.content).summary).toBe('網路封包');
        expect(loadUserNotes(lesson.id)).toBe('手打筆記 📝');
        for (const id of [saved.id, lesson.id, subtitles[0].id]) ids.add(id);
    }
    expect(ids.size).toBe(6);
    expect(invalidate).toHaveBeenCalled();
});

it('rejects a malformed final caption, unsupported versions and broken JSON before any writes', async () => {
    const data = JSON.parse(await exportJson());
    const extra = JSON.parse(JSON.stringify(data.courses[0]));
    extra.lectures[0].subtitles[0].timestamp = -1;
    data.courses.push(extra);
    for (const raw of [JSON.stringify(data), '{"format":"ClassNoteAI.lectures","version":2,"courses":[]}', '{']) {
        selectImport(raw);
        await expect(importLectureArchive()).rejects.toThrow(/JSON/);
    }
    expect(vi.mocked(invoke).mock.calls.some(([cmd]) => cmd.startsWith('save_'))).toBe(false);
});

it('does not read or write if the file dialog was cancelled', async () => {
    vi.mocked(save).mockResolvedValueOnce(null);
    vi.mocked(open).mockResolvedValueOnce(null);
    expect(await exportLectureArchive()).toBe(false);
    expect(await importLectureArchive()).toBeNull();
    expect(readTextFile).not.toHaveBeenCalled();
    expect(writeTextFile).not.toHaveBeenCalled();
});

it('stops when the account changes while reading a file', async () => {
    const json = await exportJson();
    vi.mocked(open).mockResolvedValueOnce(path);
    vi.mocked(readTextFile).mockImplementationOnce(async () => {
        await authService.setCurrentUser('second');
        return json;
    });
    await expect(importLectureArchive()).rejects.toThrow('帳號已切換');
    expect(vi.mocked(invoke).mock.calls.some(([cmd]) => cmd.startsWith('save_'))).toBe(false);
});

it('reports an interrupted write instead of claiming the lecture was imported', async () => {
    selectImport(await exportJson());
    setMockInvokeResult('save_subtitles', new Error('disk full'));
    await expect(importLectureArchive()).rejects.toThrow(/已完成 0 堂.*disk full/);
});
