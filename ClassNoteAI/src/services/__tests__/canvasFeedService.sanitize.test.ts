/**
 * Issue #167 Group A — canvasFeedService announcement text.
 * CodeQL alert #10: js/incomplete-multi-character-sanitization (line 124).
 */
import { describe, expect, it } from 'vitest';
import { parseAnnouncementsAtom } from '../canvasFeedService';

function feed(contentHtml: string): string {
    const escaped = contentHtml
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
    return `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>CS 101 Announcements Feed</title>
  <id>https://canvas.example/courses/42/announcements</id>
  <updated>2026-01-01T00:00:00Z</updated>
  <entry>
    <title>Announcement: Hello</title>
    <id>tag:1</id>
    <updated>2026-01-01T00:00:00Z</updated>
    <content type="html">${escaped}</content>
  </entry>
</feed>`;
}

function textOf(contentHtml: string): string {
    return parseAnnouncementsAtom(feed(contentHtml)).announcements[0].contentText;
}

describe('canvas announcement contentText', () => {
    it('leaves no <script when the tag is never closed', () => {
        const out = textOf('<p>Exam moved</p><script src=//evil.example/x.js ');
        expect(out).not.toContain('<script');
        expect(out).toContain('Exam moved');
    });

    it('leaves no <script when one tag is spliced into another', () => {
        expect(textOf('<p>hi</p><scr<b>x</b>ipt src=//evil.example/x.js')).not.toContain('<script');
    });

    it('drops script bodies instead of showing them as text', () => {
        const out = textOf('<p>Read this</p><script>stealCookies()</script ><p>Thanks</p>');
        expect(out).not.toContain('stealCookies');
        expect(out).toContain('Read this');
        expect(out).toContain('Thanks');
    });

    it('drops markup that was entity-encoded a second time', () => {
        const out = textOf('<p>ok</p>&lt;script src=//evil.example/x.js ');
        expect(out).not.toContain('<script');
    });

    it('keeps line breaks and paragraphs readable', () => {
        expect(textOf('<p>Line 1<br>Line 2</p><p>Para   2 &amp; more</p>')).toBe(
            'Line 1\nLine 2\n\nPara 2 & more',
        );
    });
});
