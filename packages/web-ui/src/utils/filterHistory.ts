export type FilterHistoryKind = 'where' | 'sort';

const HISTORY_LIMIT = 30;

export function filterHistoryKey(
    connectionId: string,
    database: string | null,
    schema: string | null,
    table: string,
): string {
    return `tabularis.filterHistory:${JSON.stringify([connectionId, database, schema, table])}`;
}

export function readFilterHistory(scope: string, kind: FilterHistoryKind): string[] {
    try {
        const raw = localStorage.getItem(`${scope}:${kind}`);
        const parsed: unknown = raw === null ? [] : JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        return parsed
            .filter((entry): entry is string => typeof entry === 'string' && !!entry.trim())
            .slice(0, HISTORY_LIMIT);
    } catch {
        return [];
    }
}

export function recordFilterHistory(scope: string, kind: FilterHistoryKind, clause: string): void {
    const entry = clause.trim();
    if (!entry) return;
    const recent = readFilterHistory(scope, kind);
    if (recent[0] === entry) return;
    const next = [entry, ...recent.filter((value) => value !== entry)].slice(0, HISTORY_LIMIT);
    try {
        localStorage.setItem(`${scope}:${kind}`, JSON.stringify(next));
    } catch {
        // History is optional; storage errors must not interrupt filtering.
    }
}

export function clearFilterHistory(scope: string, kind: FilterHistoryKind): void {
    try {
        localStorage.removeItem(`${scope}:${kind}`);
    } catch {
        // Storage may be disabled.
    }
}
