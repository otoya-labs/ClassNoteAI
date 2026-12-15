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
