/**
 * Utility functions for date/datetime input parsing and formatting
 */

// SQL date/datetime type names that should use the DateInput component
const DATETIME_TYPES = new Set([
    'datetime',
    'timestamp',
    'timestamptz',
    'timestamp with time zone',
    'timestamp without time zone',
    'timestamp with local time zone',
]);

const TIME_TYPES = new Set(['time', 'timetz', 'time with time zone', 'time without time zone']);

export type DateInputMode = 'date' | 'datetime' | 'time';

/**
 * Returns the DateInput mode for a given SQL data type, or null if not a date/time type.
 * Accepts optional fractional-seconds precision (e.g. `datetime(3)`, `timestamp(6) with time zone`).
 */
export function getDateInputMode(dataType: string): DateInputMode | null {
    const lower = dataType.toLowerCase().trim();
    if (lower === 'date') return 'date';
    const normalized = lower.replace(/^([a-z]+)\s*\(\s*\d+\s*\)/, '$1').replace(/\s+/g, ' ');
    if (DATETIME_TYPES.has(normalized)) return 'datetime';
    if (TIME_TYPES.has(normalized)) return 'time';
    return null;
}

export interface ParsedDateTime {
    day: number;
    month: number; // 1-based
    year: number;
    hours: number;
    minutes: number;
    seconds: number;
}

const MONTH_NAMES = [
    'January',
    'February',
    'March',
    'April',
    'May',
    'June',
    'July',
    'August',
    'September',
    'October',
    'November',
    'December',
];

export function getMonthNames(): string[] {
    return MONTH_NAMES;
}

/**
 * Parses a date/datetime string (ISO 8601 or common SQL formats) into components.
 * Returns a default (today's date, midnight) if parsing fails.
 */
export function parseDateTime(value: string): ParsedDateTime {
    const now = new Date();
    const fallback: ParsedDateTime = {
        day: now.getDate(),
        month: now.getMonth() + 1,
        year: now.getFullYear(),
        hours: 0,
        minutes: 0,
        seconds: 0,
    };

    if (!value || value.trim() === '') return fallback;

    // Match: YYYY-MM-DD HH:MM:SS or YYYY-MM-DDTHH:MM:SS (with optional timezone/ms)
    const fullMatch = value.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})/);
    if (fullMatch) {
        return {
            year: parseInt(fullMatch[1], 10),
            month: parseInt(fullMatch[2], 10),
            day: parseInt(fullMatch[3], 10),
            hours: parseInt(fullMatch[4], 10),
            minutes: parseInt(fullMatch[5], 10),
            seconds: parseInt(fullMatch[6], 10),
        };
    }

    // Match: YYYY-MM-DD HH:MM (no seconds)
    const noSecsMatch = value.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/);
    if (noSecsMatch) {
        return {
            year: parseInt(noSecsMatch[1], 10),
            month: parseInt(noSecsMatch[2], 10),
            day: parseInt(noSecsMatch[3], 10),
            hours: parseInt(noSecsMatch[4], 10),
            minutes: parseInt(noSecsMatch[5], 10),
            seconds: 0,
        };
    }

    // Match: YYYY-MM-DD only
    const dateMatch = value.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (dateMatch) {
        return {
            year: parseInt(dateMatch[1], 10),
            month: parseInt(dateMatch[2], 10),
            day: parseInt(dateMatch[3], 10),
            hours: 0,
            minutes: 0,
            seconds: 0,
        };
    }

    // Match: HH:MM:SS or HH:MM (time only)
    const timeMatch = value.match(/^(\d{2}):(\d{2})(?::(\d{2}))?/);
    if (timeMatch) {
        return {
            ...fallback,
            hours: parseInt(timeMatch[1], 10),
            minutes: parseInt(timeMatch[2], 10),
            seconds: parseInt(timeMatch[3] ?? '0', 10),
        };
    }

    return fallback;
}

function pad2(n: number): string {
    return String(n).padStart(2, '0');
}

/**
 * Formats parsed components back to a SQL-compatible string.
 */
export function formatDateTime(dt: ParsedDateTime, mode: DateInputMode): string {
    // Four digits, so a year typed digit by digit still parses on the next render.
    const datePart = `${String(dt.year).padStart(4, '0')}-${pad2(dt.month)}-${pad2(dt.day)}`;
    const timePart = `${pad2(dt.hours)}:${pad2(dt.minutes)}:${pad2(dt.seconds)}`;
    if (mode === 'date') return datePart;
    if (mode === 'time') return timePart;
    return `${datePart} ${timePart}`;
}

/**
 * Returns the number of days in a given month/year.
 */
export function daysInMonth(month: number, year: number): number {
    return new Date(year, month, 0).getDate();
}

// A date and time up to its last field. The lookahead leaves malformed times out.
const DATETIME_FIELDS = /^\d{4}-\d{2}-\d{2}([T ])\d{2}:\d{2}(?::\d{2})?(?![\d:])/;
const TIME_FIELDS = /^\d{2}:\d{2}(?::\d{2})?(?![\d:])/;

/**
 * Changes some components of a date/datetime string and keeps what the
 * components can't hold: the `T` separator, and the fractional seconds and time
 * zone after the time. The day is clamped to the resulting month.
 */
export function updateDateTime(
    value: string,
    changes: Partial<ParsedDateTime>,
    mode: DateInputMode,
): string {
    const next = {...parseDateTime(value), ...changes};
    // A year below 1000 is still being typed: clamping to it would lose 29 Feb.
    if (next.year >= 1000) next.day = Math.min(next.day, daysInMonth(next.month, next.year));
    const formatted = formatDateTime(next, mode);
    if (mode === 'date') return formatted;

    const fields = value.match(DATETIME_FIELDS) ?? value.match(TIME_FIELDS);
    if (!fields) return formatted;
    return formatted.replace(' ', fields[1] ?? ' ') + value.slice(fields[0].length);
}
