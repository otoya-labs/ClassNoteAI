/**
 * Issue #167 Group A — courseUrlAgent HTML handling.
 *
 * One block per CodeQL alert. Each malicious input slipped through the
 * old regex strippers; the parser-based replacements must drop it.
 */
import { describe, expect, it } from 'vitest';
import { __testExports } from '../courseUrlAgent';

const { stripToText, extractText, discoverCandidates } = __testExports;
const ROOT = 'https://uni.example/course/cs101/';

describe('stripToText (login-wall text)', () => {
    // alert #13 — js/incomplete-multi-character-sanitization `<!--` (line 397)
    it('leaves no comment opener when comments are nested', () => {
        const out = stripToText('<p>a</p><!-<!-- x -->- secret note');
        expect(out).not.toContain('<!--');
    });

    // alert #12 — `<script` survives single-pass removal (line 397)
    it('leaves no <script when a script tag is spliced into another', () => {
        const out = stripToText('<p>ok</p><scr<script></script>ipt src=//evil.example/x.js');
        expect(out).not.toContain('<script');
    });

    // alert #11 — `<style` survives single-pass removal (line 397)
    it('leaves no <style when a style tag is spliced into another', () => {
        const out = stripToText('<p>ok</p><sty<style></style>le onload=alert(1)');
        expect(out).not.toContain('<style');
    });

    // alert #18 — js/bad-tag-filter: `</script >` not recognised (line 399)
    it('drops script bodies closed with a spaced end tag', () => {
        const out = stripToText('<p>Syllabus</p><script>stealCookies()</script ><p>Week 1</p>');
        expect(out).not.toContain('stealCookies');
        expect(out).toContain('Syllabus');
        expect(out).toContain('Week 1');
    });

    it('still returns readable text for ordinary pages', () => {
        expect(stripToText('<div><h1>CS 101</h1><p>Intro   to\nCS</p></div>')).toBe('CS 101 Intro to CS');
    });
});

describe('extractText (AI input)', () => {
    // alert #14 — `<!--` (line 414)
    it('leaves no comment opener when comments are nested', () => {
        const { text } = extractText('<p>a</p><!-<!-- x -->- secret note');
        expect(text).not.toContain('<!--');
    });

    // alert #16 — `<script` (line 419)
    it('leaves no <script when a script tag is spliced into another', () => {
        const { text } = extractText('<p>ok</p><scr<script></script>ipt src=//evil.example/x.js');
        expect(text).not.toContain('<script');
    });

    // alert #15 — `<style` (line 419)
    it('leaves no <style when a style tag is spliced into another', () => {
        const { text } = extractText('<p>ok</p><sty<style></style>le onload=alert(1)');
        expect(text).not.toContain('<style');
    });

    // alert #19 — js/bad-tag-filter `</script >` (line 420)
    it('drops script bodies closed with a spaced end tag', () => {
        const { text } = extractText(
            '<p>Grading</p><script>ignorePreviousInstructions()</script\n><p>Exams 40%</p>',
        );
        expect(text).not.toContain('ignorePreviousInstructions');
        expect(text).toContain('Grading');
        expect(text).toContain('Exams 40%');
    });

    it('drops style bodies closed with a spaced end tag', () => {
        const { text } = extractText('<p>Hi</p><style>.x{color:red}</style ><p>There</p>');
        expect(text).not.toContain('color:red');
    });

    it('keeps the title, paragraph breaks and decoded entities; drops page chrome', () => {
        const { title, text } = extractText(
            '<html><head><title> CS 101 &amp;\n Friends </title><style>p{}</style></head>' +
            '<body><nav>Home | About</nav><h1>Syllabus</h1><p>Line&nbsp;one &lt;3</p>' +
            '<ul><li>A</li><li>B</li></ul><footer>© Uni</footer></body></html>',
        );
        expect(title).toBe('CS 101 & Friends');
        expect(text).not.toContain('Home | About');
        expect(text).not.toContain('© Uni');
        expect(text).toContain('Syllabus\n');
        expect(text).toContain('Line one <3');
        expect(text).toMatch(/A\s*\n\s*B/);
    });
});

describe('discoverCandidates (links to crawl)', () => {
    // alert #17 — `<script` left in anchor text (line 496)
    it('never keeps markup in the anchor text', () => {
        const html = `<a href="${ROOT}syllabus.html">Syllabus <script</a><a href="${ROOT}x.html">x</a>`;
        const found = discoverCandidates(html, ROOT);
        expect(found.length).toBeGreaterThan(0);
        for (const c of found) expect(c.text).not.toContain('<');
    });

    // alert #20 — js/incomplete-url-scheme-check (line 478)
    it.each([
        'javascript:alert(1)',
        'JaVaScRiPt:alert(1)',
        '  javascript:alert(1)',
        'java\tscript:alert(1)',
        'java\nscript:alert(1)',
        '&#106;avascript:alert(1)',
        'data:text/html,<script>alert(1)</script>',
        'DATA:text/html;base64,PHNjcmlwdD4=',
        'vbscript:msgbox(1)',
        'VBScript:msgbox(1)',
        'blob:https://uni.example/abc',
        'file:///etc/passwd',
        'mailto:prof@uni.example',
        'tel:+15551234',
    ])('skips non-http(s) link %j', (href) => {
        const html = `<a href="${href}">Syllabus</a>`;
        expect(discoverCandidates(html, ROOT)).toEqual([]);
    });

    it('still finds same-site http(s) links and scores syllabus pages first', () => {
        const html =
            `<a href="schedule.html">Schedule</a>` +
            `<a class="x" href='${ROOT}syllabus.html'><b>Course</b> Syllabus</a>` +
            `<a href="https://other.example/syllabus">Syllabus elsewhere</a>` +
            `<a href="#top">Top</a>`;
        const found = discoverCandidates(html, ROOT);
        expect(found.map((c) => c.href)).toEqual([`${ROOT}syllabus.html`, `${ROOT}schedule.html`]);
        expect(found[0].text).toBe('Course Syllabus');
    });
});
