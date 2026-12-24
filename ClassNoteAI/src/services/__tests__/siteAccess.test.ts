import { invoke } from '@tauri-apps/api/core';
import { fetch as pluginFetch } from '@tauri-apps/plugin-http';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import capability from '../../../src-tauri/capabilities/default.json';
import { fetchCalendarFeed } from '../canvasFeedService';
import { processCourseUrl } from '../courseUrlAgent';

vi.unmock('../siteAccess');
vi.mock('../llm', () => ({ extractSyllabus: vi.fn(async () => ({ topic: 'Networks' })) }));

const PAGE = `<html><head><title>Networks</title></head><body><p>${'Week 1: routing. '.repeat(1000)}</p></body></html>`;
const ICS = 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:event-assignment-1\r\nSUMMARY:HW [Net]\r\nDTSTART;VALUE=DATE:20261214\r\nEND:VEVENT\r\nEND:VCALENDAR';

/** Answers like the native side: a site has to be allowed before it is read. */
function nativeSide(options: { allow?: boolean; body?: string; contentType?: string } = {}) {
    const { allow = true, body = PAGE, contentType = 'text/html' } = options;
    const allowed = new Set<string>();
    vi.mocked(invoke).mockImplementation(async (command, args) => {
        const { url } = (args ?? {}) as { url: string };
        if (command === 'allow_site') {
            if (!allow) throw { kind: 'not-allowed', message: '沒有允許連到 www.example.edu，所以沒有讀取。' };
            allowed.add(new URL(url).host);
            return undefined;
        }
        if (command === 'fetch_public_page') {
            if (!allowed.has(new URL(url).host)) throw { kind: 'not-allowed', message: '還沒有允許連到這個網站' };
            return { status: 200, finalUrl: url, contentType, body };
        }
        return null;
    });
}

async function run(url: string) {
    const steps = processCourseUrl(url);
    for (;;) {
        const step = await steps.next();
        if (step.done) return step.value;
    }
}

beforeEach(() => {
    vi.mocked(invoke).mockReset();
    // What the plugin answers for a site outside the renderer's scope.
    vi.mocked(pluginFetch).mockReset().mockRejectedValue('url not allowed on the configured scope');
});

describe('sites the user pasted', () => {
    it('reads a course page outside the renderer HTTP scope', async () => {
        nativeSide();
        const result = await run('https://www.example.edu/cs101/');
        expect(result.title).toBe('Networks');
        expect(result.sourceUrls).toEqual(['https://www.example.edu/cs101/']);
        expect(pluginFetch).not.toHaveBeenCalled();
    });

    it('reads nothing when the user refuses the site, and says so', async () => {
        nativeSide({ allow: false });
        await expect(run('https://www.example.edu/cs101/')).rejects.toMatchObject({
            kind: 'not-allowed', message: '沒有允許連到 www.example.edu，所以沒有讀取。',
        });
        expect(vi.mocked(invoke).mock.calls.map(([command]) => command)).toEqual(['allow_site']);
    });

    it('reads a Canvas calendar on the school\'s own domain once allowed', async () => {
        nativeSide({ body: ICS, contentType: 'text/calendar' });
        const { allowSite } = await import('../siteAccess');
        const url = 'https://canvas.example.edu/feeds/calendars/user_x.ics';
        // A background refresh never asks; it explains instead, and does not retry.
        await expect(fetchCalendarFeed(url)).rejects.toThrow('還沒有允許');
        expect(invoke).toHaveBeenCalledTimes(1);
        await allowSite(url, 'feed');
        expect((await fetchCalendarFeed(url)).events).toHaveLength(1);
    });

    it('retries when the connection fails but not when the site is refused', async () => {
        vi.useFakeTimers();
        vi.mocked(invoke).mockRejectedValue({ kind: 'network', message: '連不上 canvas.example.edu' });
        const failed = expect(fetchCalendarFeed('https://canvas.example.edu/x.ics')).rejects.toThrow(/^無法連線至 Canvas/);
        await vi.runAllTimersAsync();
        await failed;
        expect(invoke).toHaveBeenCalledTimes(3);
        vi.useRealTimers();
    });

    it('keeps the renderer scope to named services', () => {
        const scope = capability.permissions.flatMap((p) =>
            typeof p === 'object' && p.identifier === 'http:allow-fetch'
                ? (p.allow as { url: string }[]).map(({ url }) => url) : []);
        expect(scope.length).toBeGreaterThan(0);
        for (const url of scope) {
            expect(url).toMatch(/^(https:\/\/(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+|http:\/\/(localhost|127\.0\.0\.1):\*)\//);
        }
    });
});
