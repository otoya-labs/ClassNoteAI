/**
 * Parse course.syllabus_info.time strings into week-grid events.
 *
 * Real syllabus time strings encountered in the wild:
 *   "週一 14:00-15:30"
 *   "週一、週三 10:00-11:30"
 *   "Mon 14:00-15:30"
 *   "周二 09:00 - 10:30"
 *
 * We aim for the common Mandarin shape and tolerate a few variants;
 * anything we can't parse just yields zero events for that course
 * (the grid stays empty for that day, per "留白" rule — no error).
 */
import { calendarDate } from '../../utils/calendarDate';
import type { Course } from '../../types';

export interface WeekEvent {
    courseId: string;
    courseTitle: string;
    weekday: 1 | 2 | 3 | 4 | 5 | 6 | 7;
    startHour: number; // 14.0 = 14:00, 14.5 = 14:30
    durationH: number; // 1.5 = 90 min
}

const WEEKDAY_TABLE: Record<string, 1 | 2 | 3 | 4 | 5 | 6 | 7> = {
    '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '日': 7, '天': 7,
    'mon': 1, 'tue': 2, 'wed': 3, 'thu': 4, 'fri': 5, 'sat': 6, 'sun': 7,
};

function parseHour(hhmm: string): number | null {
    const m = hhmm.match(/^(\d{1,2}):(\d{2})$/);
    if (!m) return null;
    const h = parseInt(m[1], 10);
    const mn = parseInt(m[2], 10);
    if (isNaN(h) || isNaN(mn) || h < 0 || h > 23 || mn < 0 || mn > 59) return null;
    return h + mn / 60;
}

function parseDate(iso?: string): Date | null {
    if (!iso) return null;
    const trimmed = iso.trim();
    if (!trimmed) return null;
    // Accept YYYY-MM-DD with optional time
    const d = calendarDate(trimmed);
    if (isNaN(d.getTime())) return null;
    return d;
}

export interface WeekRange {
    /** Monday 00:00 of the displayed week. */
    weekStart: Date;
    /** Sunday 23:59:59.999 of the displayed week. */
    weekEnd: Date;
}

export function parseMeetingTime(raw: string) {
    const match = raw.match(/(\d{1,2}:\d{2})\s*[-–~]\s*(\d{1,2}:\d{2})/);
    if (!match) return null;
    const start = parseHour(match[1]);
    const end = parseHour(match[2]);
    if (start === null || end === null || end <= start) return null;
    return { start, end, label: `${match[1].padStart(5, '0')}-${match[2].padStart(5, '0')}` };
}

export function parseWeekdaysFromTime(raw: string) {
    // Find weekdays (could be multiple — "週一、週三")
    const weekdays: Set<number> = new Set();
    // Mandarin: 週X / 周X / 星期X
    const cnRe = /(?:週|周|星期)\s*([一二三四五六日天])/g;
    let m: RegExpExecArray | null;
    while ((m = cnRe.exec(raw))) {
        const w = WEEKDAY_TABLE[m[1]];
        if (w) weekdays.add(w);
    }
    // English: Mon Tue ...
    const enRe = /\b(Mon|Tue|Wed|Thu|Fri|Sat|Sun)\b/gi;
    while ((m = enRe.exec(raw))) {
        const w = WEEKDAY_TABLE[m[1].toLowerCase()];
        if (w) weekdays.add(w);
    }
    return weekdays;
}

/** Keep today's class visible until it ends, including on the last day of term. */
export function courseMeetings(course: Course, now: Date) {
    const sy = course.syllabus_info;
    const raw = sy?.time?.trim() || '';
    const days = parseWeekdaysFromTime(raw);
    const range = parseMeetingTime(raw);
    const first = parseDate(sy?.start_date);
    const last = parseDate(sy?.end_date);
    first?.setHours(0, 0, 0, 0);
    last?.setHours(23, 59, 59, 999);
    const meetings: { course: Course; date: Date; current: boolean; daysAway: number; timeRange?: string }[] = [];
    if (!days.size) return meetings;
    for (let i = 0; i < 14; i++) {
        const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() + i);
        if (first && date < first) continue;
        if (last && date > last) break;
        if (!days.has(date.getDay() || 7)) continue;
        if (range) {
            const end = new Date(date);
            end.setMinutes(Math.round(range.end * 60));
            if (now >= end) continue;
            date.setMinutes(Math.round(range.start * 60));
        }
        const current = !!range && date <= now;
        meetings.push({ course, date, current, daysAway: i, timeRange: range?.label });
        if (!current) break;
    }
    return meetings;
}

function parseCourseTime(course: Course, range?: WeekRange): WeekEvent[] {
    const raw = course.syllabus_info?.time?.trim();
    if (!raw) return [];
    const time = parseMeetingTime(raw);
    if (!time) return [];
    const { start, end } = time;
    const weekdays = parseWeekdaysFromTime(raw);

    // A semester can start or end in the middle of the displayed week.
    const first = parseDate(course.syllabus_info?.start_date);
    const last = parseDate(course.syllabus_info?.end_date);
    first?.setHours(0, 0, 0, 0);
    last?.setHours(23, 59, 59, 999);
    const meetings = Array.from(weekdays).filter(wd => {
        if (!range) return true;
        const day = new Date(range.weekStart);
        day.setDate(day.getDate() + wd - 1);
        return (!first || day >= first) && (!last || day <= last);
    });
    return meetings.map((wd) => ({
        courseId: course.id,
        courseTitle: course.title,
        weekday: wd as WeekEvent['weekday'],
        startHour: start,
        durationH: end - start,
    }));
}

/**
 * All events across all courses for the displayed week.
 *
 * If `range` is given, courses with start_date / end_date outside the week
 * are filtered out — handles semester transitions cleanly. Without a range,
 * every course is always shown (matches v0.6 behaviour).
 */
export function deriveWeekEvents(
    courses: Course[],
    range?: WeekRange,
): WeekEvent[] {
    return courses.flatMap((c) => parseCourseTime(c, range));
}
