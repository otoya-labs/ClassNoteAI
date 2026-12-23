/**
 * Default name for a freshly created lecture: 「第 3 堂 · 12/23」. Every new
 * lecture used to be called 「新課堂」, so the course list and search results
 * were a column of identical names. The number is the lecture's position in
 * the course at creation time; the user can still rename it on the review page.
 */
export function defaultLectureTitle(ordinal: number, date: Date): string {
    const mm = String(date.getMonth() + 1).padStart(2, '0');
    const dd = String(date.getDate()).padStart(2, '0');
    return `第 ${ordinal} 堂 · ${mm}/${dd}`;
}
