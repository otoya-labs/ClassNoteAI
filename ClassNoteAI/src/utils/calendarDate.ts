/** Date-only values from HTML inputs and all-day calendars have no UTC offset. */
export function calendarDate(iso: string): Date {
    return new Date(/^\d{4}-\d{2}-\d{2}$/.test(iso) ? iso + 'T00:00:00' : iso);
}

/** Local YYYY-MM-DD for both scheduled dates and recorded timestamps. */
export function calendarDayKey(value: string | Date): string {
    const date = typeof value === 'string' ? calendarDate(value) : value;
    if (Number.isNaN(date.getTime())) return '';
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${date.getFullYear()}-${month}-${day}`;
}

// The syllabus prompt requests an optional (MM/DD) at the start. A
// fraction in the topic itself, e.g. "Chapter 4/5", is not a class date.
export const scheduleDatePrefix = /^\s*(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)(?:day|s)?|(?:週|周|星期)[一二三四五六日天])?\s*\(?\s*(?:(\d{4})[/-])?(\d{1,2})[/-](\d{1,2})\b\s*\)?\s*[:：—-]?\s*/i;

/** Difference between local calendar dates, independent of clock time or DST. */
export function calendarDaysFrom(date: Date, from: Date): number {
    const day = (value: Date) => Date.UTC(value.getFullYear(), value.getMonth(), value.getDate());
    return (day(date) - day(from)) / 86_400_000;
}
