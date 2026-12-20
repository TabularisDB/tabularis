import {describe, it, expect} from 'vitest';
import {
    buildSourcePickerEntries,
    isSelectableSource,
    PROJECT_CONFIG_SOURCE_ID,
    TABULARIS_SOURCE_ID,
    visibleSourceIds,
    type SourcePickerEntry,
} from '@/utils/importSources';
import type {ImportSourceInfo} from '@/types/connectionImport';

const source = (
    id: string,
    displayName: string,
    overrides: Partial<ImportSourceInfo> = {},
): ImportSourceInfo => ({
    id,
    displayName,
    available: true,
    connectionCount: 1,
    readsPasswordsFromKeychain: false,
    needsFile: false,
    manualPathSupported: false,
    ...overrides,
});

const LABELS = {jetbrains: 'JetBrains IDEs'};

const names = (entries: SourcePickerEntry[]) =>
    entries.map((e) =>
        e.kind === 'group'
            ? `${e.label}: ${e.sources.map((s) => s.displayName).join(', ')}`
            : e.source.displayName,
    );

describe('isSelectableSource', () => {
    it('accepts a source that found data', () => {
        expect(isSelectableSource(source('dbeaver', 'DBeaver'))).toBe(true);
    });

    it('accepts file and manual-path sources without data', () => {
        expect(
            isSelectableSource(source('navicat', 'Navicat', {available: false, needsFile: true})),
        ).toBe(true);
        expect(
            isSelectableSource(
                source('tableplus', 'TablePlus', {available: false, manualPathSupported: true}),
            ),
        ).toBe(true);
    });

    it('rejects a source without data, file or manual path', () => {
        expect(isSelectableSource(source('dbeaver', 'DBeaver', {available: false}))).toBe(false);
    });
});

describe('buildSourcePickerEntries', () => {
    const sources = [
        source(TABULARIS_SOURCE_ID, 'Tabularis', {needsFile: true}),
        source('dbeaver', 'DBeaver', {available: false}),
        source('tableplus', 'TablePlus', {available: false, manualPathSupported: true}),
        source('datagrip', 'DataGrip', {available: false, group: 'jetbrains'}),
        source('pycharm', 'PyCharm', {group: 'jetbrains'}),
        source('goland', 'GoLand', {group: 'jetbrains'}),
        source('sequelace', 'Sequel Ace'),
        source('heidisql', 'HeidiSQL', {available: false, needsFile: true}),
        source(PROJECT_CONFIG_SOURCE_ID, 'Project Configuration (.env / Compose)', {
            available: false,
            manualPathSupported: true,
        }),
    ];

    it('hides sources that cannot be selected', () => {
        const shown = names(buildSourcePickerEntries(sources, '', LABELS));
        expect(shown).not.toContain('DBeaver');
        expect(shown.join('|')).not.toContain('DataGrip');
    });

    it('puts Tabularis first, Project Configuration last, and the rest by name', () => {
        expect(names(buildSourcePickerEntries(sources, '', LABELS))).toEqual([
            'Tabularis',
            'HeidiSQL',
            'JetBrains IDEs: GoLand, PyCharm',
            'Sequel Ace',
            'TablePlus',
            'Project Configuration (.env / Compose)',
        ]);
    });

    it('shows the group for a single source', () => {
        const onlyPyCharm = sources.filter((s) => s.id !== 'goland');
        expect(names(buildSourcePickerEntries(onlyPyCharm, '', LABELS))).toContain(
            'JetBrains IDEs: PyCharm',
        );
    });

    it('leaves out the group when none of its sources can be selected', () => {
        const noIde = sources.filter((s) => s.group !== 'jetbrains' || s.id === 'datagrip');
        expect(names(buildSourcePickerEntries(noIde, '', LABELS)).join('|')).not.toContain(
            'JetBrains',
        );
    });

    it('filters by source name, case-insensitive, also inside a group', () => {
        expect(names(buildSourcePickerEntries(sources, 'char', LABELS))).toEqual([
            'JetBrains IDEs: PyCharm',
        ]);
        expect(names(buildSourcePickerEntries(sources, '  heidi ', LABELS))).toEqual(['HeidiSQL']);
    });

    it('keeps every source of a group whose label matches', () => {
        expect(names(buildSourcePickerEntries(sources, 'jetbrains', LABELS))).toEqual([
            'JetBrains IDEs: GoLand, PyCharm',
        ]);
    });

    it('returns no entries when nothing matches', () => {
        expect(buildSourcePickerEntries(sources, 'oracle', LABELS)).toEqual([]);
    });

    it('falls back to the group id without a label', () => {
        expect(names(buildSourcePickerEntries(sources, 'pycharm', {}))).toEqual([
            'jetbrains: PyCharm',
        ]);
    });
});

describe('visibleSourceIds', () => {
    const entries = buildSourcePickerEntries(
        [
            source(TABULARIS_SOURCE_ID, 'Tabularis', {needsFile: true}),
            source('pycharm', 'PyCharm', {group: 'jetbrains'}),
            source('goland', 'GoLand', {group: 'jetbrains'}),
        ],
        '',
        LABELS,
    );

    it('includes top-level sources and the sources of expanded groups', () => {
        expect([...visibleSourceIds(entries, {})].sort()).toEqual([
            'goland',
            'pycharm',
            TABULARIS_SOURCE_ID,
        ]);
    });

    it('leaves out the sources of a collapsed group', () => {
        expect([...visibleSourceIds(entries, {jetbrains: true})]).toEqual([TABULARIS_SOURCE_ID]);
    });
});
