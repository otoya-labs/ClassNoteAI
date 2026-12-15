// The installed BGE model encodes English. Character pairs provide a
// language-independent signal when CJK questions and notes have no spaces.
const cjk = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/;
const token = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]+|[a-z0-9]+(?:[-_][a-z0-9]+)*/gi;
const stop = new Set((
    'a an the and or of on in at for to about that this these those it its is are were was be do does did ' +
    'what where how why when which who whom can could should would will may you your we our i my ' +
    'please me explain tell lecture class course according based answer question following compare comparison ' +
    'from by with as more than into final between difference contrast ' +
    '什麼 麼是 是什 請問 請用 多少 的是 這堂 堂課 這個 一個 老師 回答 根據'
).split(' '));

export function tokenizePassage(text: string): string[] {
    return (text.normalize('NFKC').toLowerCase().match(token) ?? []).flatMap(word => {
        if (!cjk.test(word)) {
            if (/^[a-z]{3,}ies$/.test(word)) return [word.slice(0, -3) + 'y'];
            if (/^[a-z]{3,}s$/.test(word) && !/(ss|us|is)$/.test(word)) return [word.slice(0, -1)];
            return [word];
        }
        return Array.from({ length: word.length - 1 }, (_, i) => word.slice(i, i + 2));
    }).filter(term => !stop.has(term));
}

export function queryEvidence(query: string, passage: string, similarity = 0): boolean {
    const tokens = new Set(tokenizePassage(query));
    if (!tokens.size) return false;
    const terms = new Set(tokenizePassage(passage));
    // A slide may give a clock reading without saying "time". Count that
    // as one signal only when an independent subject also matches. Keep
    // these loose word forms out of identifier and general topic searches.
    if (tokens.has('time') && /\b(?:[01]?\d|2[0-3]):[0-5]\d\b/.test(passage)) {
        const root = (word: string) => word.replace(/^([a-z]{4,})(?:ing|ly|time)$/, '$1');
        const subjects = new Set([...terms].map(root));
        for (const word of tokens) {
            if (word !== 'time' && /^[a-z]{4,}$/.test(word) && subjects.has(root(word))) return true;
        }
    }
    let hits = 0;
    for (const term of tokens) {
        if (!terms.has(term)) continue;
        // Preserve the complete identifier (e.g. BIO-104). A shared prefix
        // or a term such as "final" in "final exam date" is insufficient.
        if (/\d/.test(term) && /[a-z]/.test(term)) return true;
        if (!cjk.test(query) && similarity >= 0.65 && term.length >= 4) return true;
        if (++hits >= Math.min(2, tokens.size)) return true;
    }
    return false;
}
