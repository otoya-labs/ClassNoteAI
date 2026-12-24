/**
 * Private Canvas links are kept by the native side (`canvas_links.rs`). What
 * is left to the renderer: they must not leave in a backup or an AI prompt,
 * and importing a backup must not drop the one this install has.
 */
import { invoke } from '@tauri-apps/api/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppSettings, Course } from '../../types';
import { extractSyllabus } from '../llm';
import { storageService } from '../storageService';

vi.mock('../llm', () => ({ extractSyllabus: vi.fn(async () => ({ topic: 'Networks' })) }));

const LINK = 'https://canvas.example.edu/feeds/calendars/user_private.ics';

const settings = (canvas: Record<string, unknown>) =>
    JSON.stringify({ theme: 'dark', integrations: { canvas: { ignored_course_ids: ['7'], ...canvas } } });

let saved: Record<string, string>;
let current: string | null;

beforeEach(() => {
    saved = {};
    current = null;
    vi.mocked(invoke).mockReset().mockImplementation(async (command, args) => {
        const a = (args ?? {}) as Record<string, string>;
        if (command === 'list_lectures') return [];
        if (command === 'get_all_settings') return [{ key: 'default_user::app_settings', value: current }];
        if (command === 'get_setting') return current;
        if (command === 'save_setting') saved[a.key] = a.value;
        return null;
    });
});

const importSettings = async (value: string) => {
    const result = await storageService.importData(JSON.stringify({ lectures: [], settings: { app_settings: value } }));
    expect(result.errors).toEqual([]);
    return (JSON.parse(saved.app_settings) as AppSettings).integrations?.canvas;
};

describe('private Canvas links', () => {
    it.each([
        ['still in the row', { calendar_rss: LINK }],
        ['in the credential store', { calendar_rss_stored: true }],
    ])('stay out of a backup when %s', async (_where, canvas) => {
        current = settings(canvas);
        const exported = JSON.parse(await storageService.exportAllData());
        expect(JSON.stringify(exported)).not.toContain('user_private');
        const row = JSON.parse(exported.settings.app_settings);
        // On another computer the marker would claim a link that is not there.
        expect(row.integrations.canvas).toEqual({ ignored_course_ids: ['7'] });
        expect(row.theme).toBe('dark');
    });

    it('survive the import of a backup that has none', async () => {
        current = settings({ calendar_rss: LINK });
        expect(await importSettings(settings({}))).toMatchObject({ calendar_rss: LINK });
        current = settings({ calendar_rss_stored: true });
        expect(await importSettings(JSON.stringify({ theme: 'light' }))).toEqual({ calendar_rss_stored: true });
    });

    it('are taken from an older backup that still carries one', async () => {
        current = settings({ calendar_rss: 'https://canvas.example.edu/feeds/calendars/other.ics' });
        expect(await importSettings(settings({ calendar_rss: LINK }))).toMatchObject({ calendar_rss: LINK });
    });

    it('are not sent to the AI service when a syllabus is processed again', async () => {
        const course = {
            id: 'c1', user_id: 'default_user', title: 'Networks', description: 'Week 1: routing. '.repeat(10),
            syllabus_info: { time: 'Mon 10:00', canvas_announcements_rss: LINK },
            created_at: '', updated_at: '',
        } as Course;
        await storageService.saveCourseWithSyllabus(course, { triggerSyllabusGeneration: true });
        await vi.waitFor(() => expect(extractSyllabus).toHaveBeenCalled());
        const sent = JSON.stringify(vi.mocked(extractSyllabus).mock.calls);
        expect(sent).toContain('Mon 10:00');
        expect(sent).not.toContain('user_private');
    });

    it('are loaded again once the credential store answers', async () => {
        const reload = vi.fn();
        window.addEventListener('classnote-settings-changed', reload);
        window.dispatchEvent(new CustomEvent('classnote-provider-status-changed'));
        expect(reload).not.toHaveBeenCalled();
        current = settings({ calendar_rss_stored: true });
        await storageService.getAppSettings();
        window.dispatchEvent(new CustomEvent('classnote-provider-status-changed'));
        expect(reload).toHaveBeenCalledTimes(1);
        window.removeEventListener('classnote-settings-changed', reload);
    });
});
