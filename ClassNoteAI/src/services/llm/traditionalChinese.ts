/**
 * Simplified → Traditional (Taiwan) for AI-written text.
 *
 * Local models often answer in Simplified Chinese even when the prompt asks
 * for 繁體中文 — chapter titles came out as 「课程介绍」. Rather than depend on
 * the model, everything an LLM writes for display or storage goes through
 * OpenCC (cn → tw: Traditional characters in their Taiwan standard forms)
 * whenever the user's target language is Traditional Chinese.
 *
 * Deliberately NOT the phrase-level 'twp' table: it rewrites vocabulary, and
 * its IT-flavoured substitutions damage course terminology — 参数 became
 * 引數 and 局部極小值 became 區域性極小值 in a machine-learning summary.
 *
 * Only Han characters are ever changed, so English, numbers and punctuation
 * pass through untouched. Code is skipped entirely — fenced blocks (``` or
 * ~~~), indented blocks and `inline` spans — so identifiers, strings and
 * comments in code samples are left alone.
 *
 * The dictionaries (~1 MB) are loaded on first use, not at app start.
 */

type Convert = (text: string) => string;

let converterPromise: Promise<Convert> | null = null;

function loadConverter(): Promise<Convert> {
  if (!converterPromise) {
    converterPromise = Promise.all([
      import('opencc-js/core'),
      import('opencc-js/from/cn'),
      import('opencc-js/to/tw'),
    ])
      .then(([core, from, to]) => core.ConverterFactory(from.default, to.default))
      .catch((error) => {
        converterPromise = null; // allow a retry on the next call
        throw error;
      });
  }
  return converterPromise;
}

const HAN_PATTERN = /\p{Script=Han}/u;

/** Opening line of a fenced block: up to three spaces, then ``` or ~~~ (or longer). */
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
/** A line indented as code: four spaces or a tab. */
const INDENTED = /^(?: {4}|\t)/;
/** A list item (`- x`, `* x`, `1. x`); a deeply indented one is a nested list, not code. */
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s/;

/**
 * Convert the prose in one stretch of text, leaving inline code spans alone.
 * A span opens with a run of N backticks and closes at the next run of exactly
 * N, so `` a `b` c `` (two backticks, containing single ones) is one span.
 * An unmatched run is ordinary text.
 */
function convertOutsideInlineCode(text: string, convert: Convert): string {
  let out = '';
  let prose = '';
  let i = 0;
  while (i < text.length) {
    if (text[i] !== '`') {
      prose += text[i];
      i += 1;
      continue;
    }
    let open = i;
    while (open < text.length && text[open] === '`') open += 1;
    const run = open - i;
    // Find a closing run of exactly the same length. A span does not cross a
    // blank line (that would be a new paragraph).
    let close = -1;
    let j = open;
    while (j < text.length) {
      if (text[j] === '\n' && /^[ \t]*\n/.test(text.slice(j + 1))) break;
      if (text[j] !== '`') {
        j += 1;
        continue;
      }
      let end = j;
      while (end < text.length && text[end] === '`') end += 1;
      if (end - j === run) {
        close = end;
        break;
      }
      j = end;
    }
    if (close < 0) {
      prose += text.slice(i, open);
      i = open;
      continue;
    }
    out += convert(prose) + text.slice(i, close);
    prose = '';
    i = close;
  }
  return out + convert(prose);
}

/**
 * Convert everything except code. Code is whatever Markdown renders as code:
 *   - fenced blocks opened by ``` or ~~~ (an unclosed fence runs to the end,
 *     which is what a half-streamed answer looks like);
 *   - blocks indented by four spaces or a tab that follow a blank line;
 *   - inline spans delimited by one or more backticks.
 * Identifiers, strings and comments inside them are left exactly as written.
 */
function convertOutsideCode(text: string, convert: Convert): string {
  const lines = text.split('\n');
  const out: string[] = [];
  let prose: string[] = [];
  const flushProse = () => {
    if (prose.length > 0) {
      out.push(convertOutsideInlineCode(prose.join('\n'), convert));
      prose = [];
    }
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const fence = FENCE_OPEN.exec(line);
    if (fence) {
      flushProse();
      const marker = fence[1][0];
      const closing = new RegExp(`^ {0,3}\\${marker}{${fence[1].length},}[ \\t]*$`);
      const block = [line];
      i += 1;
      while (i < lines.length) {
        block.push(lines[i]);
        const closed = closing.test(lines[i]);
        i += 1;
        if (closed) break;
      }
      out.push(block.join('\n'));
      continue;
    }

    const previous = i > 0 ? lines[i - 1] : '';
    const startsIndentedBlock =
      INDENTED.test(line) &&
      line.trim() !== '' &&
      !LIST_ITEM.test(line) &&
      (i === 0 || previous.trim() === '');
    if (startsIndentedBlock) {
      flushProse();
      const block: string[] = [];
      while (i < lines.length && (INDENTED.test(lines[i]) || lines[i].trim() === '')) {
        block.push(lines[i]);
        i += 1;
      }
      // Trailing blank lines belong to the prose that follows.
      let trailing = 0;
      while (block.length > 0 && block[block.length - 1].trim() === '') {
        block.pop();
        trailing += 1;
      }
      out.push(block.join('\n'));
      i -= trailing;
      continue;
    }

    prose.push(line);
    i += 1;
  }
  flushProse();
  return out.join('\n');
}

/**
 * Should AI output be normalised to Traditional Chinese?
 * True when the app's target language is Traditional Chinese (the default).
 */
export async function wantsTraditionalChinese(): Promise<boolean> {
  try {
    const { storageService } = await import('../storageService');
    const target = (await storageService.getAppSettings())?.translation?.target_language;
    return isTraditionalTarget(target);
  } catch {
    return true; // default target language is zh-TW
  }
}

export function isTraditionalTarget(target: string | undefined | null): boolean {
  if (!target) return true;
  const normalized = target.toLowerCase();
  return normalized === 'zh-tw' || normalized === 'zh-hant' || normalized === 'zh-hk' || normalized === 'zh';
}

/** Convert one piece of text. Returns the input unchanged if conversion is
 *  not wanted, there is nothing to convert, or the dictionaries fail to load. */
export async function toTraditionalChinese(text: string): Promise<string> {
  if (!text || !HAN_PATTERN.test(text)) return text;
  if (!(await wantsTraditionalChinese())) return text;
  try {
    return convertOutsideCode(text, await loadConverter());
  } catch (error) {
    console.warn('[traditionalChinese] conversion unavailable, text left as-is:', error);
    return text;
  }
}

/** Convert the named string fields of each record (used for Q&A, chapters…). */
export async function fieldsToTraditionalChinese<T extends object>(
  records: T[],
  fields: (keyof T)[],
): Promise<T[]> {
  if (records.length === 0 || !(await wantsTraditionalChinese())) return records;
  return Promise.all(
    records.map(async (record) => {
      const copy = { ...record };
      for (const field of fields) {
        const value = copy[field];
        if (typeof value === 'string') {
          copy[field] = (await toTraditionalChinese(value)) as T[keyof T];
        }
      }
      return copy;
    }),
  );
}

/** Most Han characters held back while streaming, so a word that is still
 *  arriving ("头" then "发") is converted as a whole (頭髮, not 頭發). */
const STREAM_HOLD_BACK = 8;

/**
 * How much of `converted` is safe to show now. Only a trailing run of Han
 * characters can still change when the next delta arrives, so text ending in
 * anything else (English, digits, punctuation, a space) is released at once —
 * non-Chinese answers stream exactly as they came in.
 */
export function settledLength(converted: string): number {
  let held = 0;
  while (
    held < STREAM_HOLD_BACK &&
    held < converted.length &&
    HAN_PATTERN.test(converted[converted.length - 1 - held])
  ) {
    held += 1;
  }
  return converted.length - held;
}

/**
 * Wrap a stream of text deltas. The converted text is re-derived from
 * everything received so far and only the settled part is emitted, so the
 * concatenation of what comes out equals converting the complete answer.
 */
export async function* streamToTraditionalChinese(
  deltas: AsyncIterable<string>,
): AsyncGenerator<string> {
  let convert: Convert | null = null;
  if (await wantsTraditionalChinese()) {
    try {
      convert = await loadConverter();
    } catch (error) {
      console.warn('[traditionalChinese] conversion unavailable, stream left as-is:', error);
    }
  }
  if (!convert) {
    yield* deltas;
    return;
  }

  let raw = '';
  let emitted = '';
  for await (const delta of deltas) {
    raw += delta;
    const converted = convertOutsideCode(raw, convert);
    const settled = converted.slice(0, settledLength(converted));
    if (settled.length > emitted.length && settled.startsWith(emitted)) {
      yield settled.slice(emitted.length);
      emitted = settled;
    }
  }
  const final = convertOutsideCode(raw, convert);
  if (final.startsWith(emitted)) {
    if (final.length > emitted.length) yield final.slice(emitted.length);
  } else {
    // An earlier, already-shown character changed once more context arrived.
    // Rare; show the rest of the final text from where the two diverge.
    let same = 0;
    while (same < emitted.length && emitted[same] === final[same]) same += 1;
    yield final.slice(Math.max(same, emitted.length));
  }
}
