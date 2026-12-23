/**
 * In-memory stand-in for the Tauri commands behind courses and lectures, so a
 * test can drive the real storageService and the real pages end to end.
 */
import { vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';

type Row = { id: string; course_id?: string; [key: string]: unknown };

export function installFakeBackend() {
    const courses = new Map<string, Row>();
    const lectures = new Map<string, Row>();
    vi.mocked(invoke).mockImplementation((async (command: string, args: Record<string, unknown> = {}) => {
        switch (command) {
            case 'save_course': {
                const row = args.course as Row;
                courses.set(row.id, row);
                return null;
            }
            case 'get_course': return courses.get(args.id as string) ?? null;
            case 'list_courses': return [...courses.values()];
            case 'save_lecture': {
                const row = args.lecture as Row;
                lectures.set(row.id, row);
                return null;
            }
            case 'get_lecture': return lectures.get(args.id as string) ?? null;
            case 'list_lectures': return [...lectures.values()];
            case 'list_lectures_by_course':
                return [...lectures.values()].filter(row => row.course_id === args.courseId);
            case 'update_lecture_status': {
                const row = lectures.get(args.id as string);
                if (row) lectures.set(row.id, { ...row, status: args.status });
                return null;
            }
            case 'get_subtitles': return [];
            default: return command.startsWith('list_') || command.startsWith('get_all_') ? [] : null;
        }
    }) as typeof invoke);
    return { courses, lectures };
}
