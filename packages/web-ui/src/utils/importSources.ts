import type {ImportSourceInfo} from '@/types/connectionImport';

/** Synthetic source: import from a Tabularis JSON export file. */
export const TABULARIS_SOURCE_ID = 'tabularis-json';

/** Source that scans `.env` and Docker Compose files of a project. */
export const PROJECT_CONFIG_SOURCE_ID = 'project_config';

export type SourcePickerEntry =
    | {kind: 'source'; source: ImportSourceInfo}
    | {kind: 'group'; id: string; label: string; sources: ImportSourceInfo[]};

/** A source the user can pick: it found data, or it imports from a file or a chosen folder. */
export function isSelectableSource(source: ImportSourceInfo): boolean {
    return source.available || source.needsFile || source.manualPathSupported;
}

function matchesQuery(text: string, query: string): boolean {
    const needle = query.trim().toLocaleLowerCase();
    return needle === '' || text.toLocaleLowerCase().includes(needle);
}

function compareNames(a: string, b: string): number {
    return a.localeCompare(b, undefined, {sensitivity: 'base'});
}

/** Tabularis first, Project Configuration last, everything else by name. */
function rank(entry: SourcePickerEntry): number {
    if (entry.kind === 'source' && entry.source.id === TABULARIS_SOURCE_ID) return 0;
    if (entry.kind === 'source' && entry.source.id === PROJECT_CONFIG_SOURCE_ID) return 2;
    return 1;
}

function entryName(entry: SourcePickerEntry): string {
    return entry.kind === 'group' ? entry.label : entry.source.displayName;
}

/**
 * The picker entries: only selectable sources that match `query`, in picker
 * order. Sources with a `group` become one group entry, sorted by its label
 * from `groupLabels`, with its sources sorted by name. A query that matches
 * the group label keeps every source of the group.
 */
export function buildSourcePickerEntries(
    sources: ImportSourceInfo[],
    query: string,
    groupLabels: Record<string, string>,
): SourcePickerEntry[] {
    const entries: SourcePickerEntry[] = [];
    const groups = new Map<string, ImportSourceInfo[]>();

    for (const source of sources.filter(isSelectableSource)) {
        if (source.group) {
            const label = groupLabels[source.group] ?? source.group;
            if (matchesQuery(source.displayName, query) || matchesQuery(label, query)) {
                groups.set(source.group, [...(groups.get(source.group) ?? []), source]);
            }
        } else if (matchesQuery(source.displayName, query)) {
            entries.push({kind: 'source', source});
        }
    }

    for (const [id, members] of groups) {
        entries.push({
            kind: 'group',
            id,
            label: groupLabels[id] ?? id,
            sources: [...members].sort((a, b) => compareNames(a.displayName, b.displayName)),
        });
    }

    return entries.sort((a, b) => rank(a) - rank(b) || compareNames(entryName(a), entryName(b)));
}

/** Ids of the sources the picker shows: the top-level sources and the sources of expanded groups. */
export function visibleSourceIds(
    entries: SourcePickerEntry[],
    collapsedGroups: Record<string, boolean>,
): Set<string> {
    const ids = new Set<string>();
    for (const entry of entries) {
        if (entry.kind === 'source') ids.add(entry.source.id);
        else if (!collapsedGroups[entry.id]) entry.sources.forEach((s) => ids.add(s.id));
    }
    return ids;
}
