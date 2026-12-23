/**
 * safeHtml — Phase 7 W5
 *
 * Render Canvas-sourced HTML (announcement / event description) safely.
 *
 * Allow basic formatting + links; strip everything that can execute JS or
 * load remote resources sketchy enough to be a tracking pixel.
 *
 * Replaces earlier regex-based sanitizer (Phase 7 W5) — regex was bypassable
 * via `<svg/onload=>`, mixed-case tags, etc. Now backed by isomorphic-dompurify
 * (DOMPurify), the industry-standard HTML sanitizer.
 */

import DOMPurify from 'isomorphic-dompurify';

export function safeHtml(html: string): string {
    if (typeof html !== 'string' || html.length === 0) return '';
    return DOMPurify.sanitize(html, {
        ALLOWED_TAGS: [
            'a', 'b', 'i', 'em', 'strong', 'u', 'br', 'p', 'span',
            'ul', 'ol', 'li', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
            'blockquote', 'pre', 'code',
            'table', 'thead', 'tbody', 'tr', 'th', 'td',
        ],
        ALLOWED_ATTR: ['href', 'target', 'rel', 'class'],
        // Block javascript: / data: URIs (allow http(s)/mailto/tel + relative).
        ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto|tel):|[^a-z]|[a-z+.-]+(?:[^a-z+.\-:]|$))/i,
        // Unify link target + rel.
        ADD_ATTR: ['target', 'rel'],
        ADD_TAGS: [],
        // DOMPurify already strips script/style by default; explicit for safety.
        FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'svg', 'math'],
        FORBID_ATTR: ['onerror', 'onload', 'onclick', 'onmouseover', 'onmouseout', 'onfocus', 'onblur'],
    });
}

/* ════════════════════ HTML → plain text ════════════════════ */

/**
 * Elements whose *content* is never text a reader should see. DOMPurify
 * drops the element together with everything inside it.
 */
const NON_TEXT_TAGS = [
    'script', 'style', 'noscript', 'template', 'iframe', 'object', 'embed',
    'svg', 'math', 'head', 'title', 'textarea', 'select', 'audio', 'video',
    'canvas', 'noembed', 'noframes', 'plaintext', 'xmp',
];

export interface HtmlToTextOptions {
    /** Extra elements to drop together with their content (e.g. nav / footer). */
    dropTags?: string[];
    /** Text emitted when an element closes, by lower-case tag name (e.g. `{ p: '\n' }`). */
    breakAfter?: Record<string, string>;
    /** Text emitted at every other tag boundary. Default: nothing. */
    tagSeparator?: string;
}

/**
 * Convert untrusted HTML to plain text with a real HTML parser.
 *
 * Replaces the hand-rolled `.replace(/<[^>]+>/g, '')` strippers that
 * CodeQL flagged (js/incomplete-multi-character-sanitization,
 * js/bad-tag-filter): a regex cannot tell `</script >`, nested
 * `<scr<script>ipt>` or an unterminated `<script src=…` apart from text,
 * so markup — or the body of a script — leaked into the "plain" output.
 * Here DOMPurify parses the markup into an inert DOM, removes
 * script/style/etc. with their content, and we read only text nodes.
 */
export function htmlToText(html: string, options: HtmlToTextOptions = {}): string {
    if (typeof html !== 'string' || html.length === 0) return '';
    const drop = [...NON_TEXT_TAGS, ...(options.dropTags ?? [])];
    const root = DOMPurify.sanitize(html, {
        RETURN_DOM: true,
        FORBID_TAGS: drop,
        FORBID_CONTENTS: drop,
        ALLOWED_ATTR: [],
    });
    const breakAfter = options.breakAfter ?? {};
    const sep = options.tagSeparator ?? '';
    let out = '';
    const walk = (node: Node): void => {
        for (const child of Array.from(node.childNodes)) {
            if (child.nodeType === 3 /* TEXT_NODE */) {
                out += child.nodeValue ?? '';
            } else if (child.nodeType === 1 /* ELEMENT_NODE */) {
                const tag = (child as Element).localName;
                if (tag === 'br') {
                    out += breakAfter.br ?? sep;
                    continue;
                }
                out += sep;
                walk(child);
                out += breakAfter[tag] ?? sep;
            }
        }
    };
    if (root) walk(root);
    return out;
}

/** `<title>` of an untrusted HTML document, whitespace-collapsed. */
export function htmlTitle(html: string): string {
    if (typeof html !== 'string' || html.length === 0) return '';
    // DOMParser documents are inert: no script runs, nothing is fetched.
    return new DOMParser().parseFromString(html, 'text/html').title.trim();
}

/** Whether an untrusted HTML document contains a password field. */
export function htmlHasPasswordInput(html: string): boolean {
    if (typeof html !== 'string' || html.length === 0) return false;
    const doc = new DOMParser().parseFromString(html, 'text/html');
    return Array.from(doc.querySelectorAll('input')).some(
        (input) => (input.getAttribute('type') ?? '').trim().toLowerCase() === 'password',
    );
}

export interface HtmlLink {
    /** Raw `href` attribute, entity-decoded by the parser. */
    href: string;
    /** Visible anchor text, whitespace-collapsed. */
    text: string;
}

/** Every `<a href>` in an untrusted HTML document. */
export function htmlLinks(html: string): HtmlLink[] {
    if (typeof html !== 'string' || html.length === 0) return [];
    const doc = new DOMParser().parseFromString(html, 'text/html');
    doc.querySelectorAll(NON_TEXT_TAGS.filter((t) => t !== 'head' && t !== 'title').join(','))
        .forEach((el) => el.remove());
    return Array.from(doc.querySelectorAll('a[href]')).map((a) => ({
        href: a.getAttribute('href') ?? '',
        text: (a.textContent ?? '').replace(/\s+/g, ' ').trim(),
    }));
}

/**
 * Resolve a link found in untrusted HTML. Returns the absolute URL only
 * for http(s) targets — an allowlist, so `javascript:`, `data:`,
 * `vbscript:`, `blob:`, `file:` … are rejected whatever their casing or
 * embedded whitespace (the URL parser normalises `JaVa\tScRiPt:` before
 * we look at the scheme).
 */
export function resolveHttpUrl(href: string, base: string): URL | null {
    let url: URL;
    try {
        url = new URL(href, base);
    } catch {
        return null;
    }
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
}
