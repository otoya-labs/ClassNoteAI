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
 * pass through untouched. Code (fenced blocks and `inline` spans) is skipped
 * entirely, so identifiers and comments in code samples are left alone.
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

/** Fenced code blocks and inline code spans; kept verbatim. */
const CODE_PATTERN = /(```[\s\S]*?(?:```|$)|`[^`\n]*`)/g;
const HAN_PATTERN = /\p{Script=Han}/u;

function convertOutsideCode(text: string, convert: Convert): string {
  return text
    .split(CODE_PATTERN)
    .map((part, index) => (index % 2 === 1 ? part : convert(part)))
    .join('');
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
