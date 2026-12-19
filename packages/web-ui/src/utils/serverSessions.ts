import type {ServerSession} from '@/api/contract';
import type {DriverCapabilities} from '@/types/plugins';

export type SessionSortKey = 'id' | 'user' | 'host' | 'database' | 'state' | 'duration';
export type SortDirection = 'asc' | 'desc';

export const DEFAULT_STATEMENT_PREVIEW_LENGTH = 120;
export type SessionMinDurationError = 'invalid' | 'negative';
const WHOLE_SECONDS = /^\d+$/;

export function validateSessionMinDuration(raw?: string): SessionMinDurationError | null {
    const trimmed = raw?.trim() ?? '';
    if (!trimmed) return null;
    if (trimmed.startsWith('-') && WHOLE_SECONDS.test(trimmed.slice(1))) return 'negative';
    if (!WHOLE_SECONDS.test(trimmed)) return 'invalid';
    // A digit string too long for a double overflows to Infinity.
    if (!Number.isFinite(Number(trimmed))) return 'invalid';
    return null;
}

// Threshold in seconds, or null when the field is empty or unusable.
export function parseSessionMinDuration(raw?: string): number | null {
    const trimmed = raw?.trim() ?? '';
    if (!trimmed || validateSessionMinDuration(trimmed) !== null) return null;
    return Number(trimmed);
}

export function supportsServerSessions(
    capabilities: DriverCapabilities | null | undefined,
): boolean {
    return capabilities?.server_sessions === true;
}

export function formatSessionDuration(durationMs: number | null | undefined): string {
    if (durationMs === null || durationMs === undefined || !Number.isFinite(durationMs)) {
        return '—';
    }
    const clamped = Math.max(0, Math.round(durationMs));
    if (clamped < 1000) return `${clamped} ms`;
    const totalSeconds = Math.floor(clamped / 1000);
    if (totalSeconds < 60) return `${totalSeconds}s`;
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    if (minutes < 60) {
        return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
    }
    const hours = Math.floor(minutes / 60);
    const remMinutes = minutes % 60;
    return remMinutes > 0 ? `${hours}h ${remMinutes}m` : `${hours}h`;
}

export function truncateSessionQuery(
    query: string | null | undefined,
    maxLength = DEFAULT_STATEMENT_PREVIEW_LENGTH,
): {preview: string; truncated: boolean} {
    if (!query) return {preview: '', truncated: false};
    const trimmed = query.trim();
    if (!trimmed) return {preview: '', truncated: false};
    const collapsed = trimmed.replace(/\s+/g, ' ');
    if (collapsed.length <= maxLength) {
        return {preview: collapsed, truncated: collapsed !== trimmed};
    }
    return {
        preview: `${collapsed.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`,
        truncated: true,
    };
}

export function supportsServerSessionCancel(
    capabilities:
        Pick<DriverCapabilities, 'server_sessions' | 'server_session_cancel'> | null | undefined,
): boolean {
    if (!capabilities?.server_sessions) return false;
    return capabilities.server_session_cancel !== false;
}

export function isSessionActive(session: ServerSession): boolean {
    if (session.query && session.query.trim().length > 0) return true;
    const cmd = (session.command ?? '').trim().toLowerCase();
    return cmd !== '' && cmd !== 'sleep' && cmd !== 'idle';
}

export function filterServerSessions(
    sessions: readonly ServerSession[],
    search: string,
    onlyActive = false,
    minDurationSeconds: number | null = null,
): ServerSession[] {
    const needle = search.trim().toLowerCase();
    return sessions.filter((session) => {
        if (onlyActive && !isSessionActive(session)) return false;
        if (minDurationSeconds !== null) {
            if (session.duration_ms === null || !Number.isFinite(session.duration_ms)) {
                return false;
            }
            // Raw milliseconds, before formatSessionDuration rounds or floors.
            if (session.duration_ms < minDurationSeconds * 1000) return false;
        }
        if (!needle) return true;
        return [
            session.id,
            session.user,
            session.host,
            session.database,
            session.command,
            session.state,
            session.query,
        ].some((field) => field?.toLowerCase().includes(needle));
    });
}

function compareText(a: string | null | undefined, b: string | null | undefined): number {
    return (a ?? '').localeCompare(b ?? '', undefined, {numeric: true, sensitivity: 'base'});
}

export function sortServerSessions(
    sessions: readonly ServerSession[],
    key: SessionSortKey,
    direction: SortDirection,
): ServerSession[] {
    const factor = direction === 'asc' ? 1 : -1;
    return [...sessions].sort((a, b) => {
        let cmp = 0;
        switch (key) {
            case 'id':
                cmp = compareText(a.id, b.id);
                break;
            case 'user':
                cmp = compareText(a.user, b.user);
                break;
            case 'host':
                cmp = compareText(a.host, b.host);
                break;
            case 'database':
                cmp = compareText(a.database, b.database);
                break;
            case 'state':
                cmp = compareText(a.state ?? a.command, b.state ?? b.command);
                break;
            case 'duration':
                cmp = (a.duration_ms ?? -1) - (b.duration_ms ?? -1);
                break;
        }
        return cmp !== 0 ? cmp * factor : compareText(a.id, b.id);
    });
}
