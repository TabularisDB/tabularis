import {describe, expect, it} from 'vitest';
import en from '@/i18n/locales/en.json';

const locales = import.meta.glob<Record<string, unknown>>('../../src/i18n/locales/*.json', {
    eager: true,
    import: 'default',
});

function collectLeaves(obj: Record<string, unknown>, prefix = ''): string[] {
    const keys: string[] = [];
    for (const [key, value] of Object.entries(obj)) {
        const next = prefix ? `${prefix}.${key}` : key;
        if (value && typeof value === 'object' && !Array.isArray(value)) {
            keys.push(...collectLeaves(value as Record<string, unknown>, next));
        } else {
            keys.push(next);
        }
    }
    return keys;
}

describe('localRelationships i18n coverage', () => {
    const requiredKeys = [
        'sidebar.localRelationships',
        'erDiagram.localRelationship',
        'erDiagram.localRelationshipDesc',
        'dataGrid.relatedRecord',
        'dataGrid.localRelationshipBadge',
        'dataGrid.localRelationshipMultipleMatches',
        'dataGrid.refreshRelatedRecord',
        'dataGrid.openReferencedTableInNewTab',
        'dataGrid.closeRelatedPanel',
        'dataGrid.fetchingRelatedRecords',
        'dataGrid.failedToLoadReferencedRecord',
        'dataGrid.noRelatedRecordsFound',
        'dataGrid.openLocalReferenced',
        ...collectLeaves(en.localRelationships as Record<string, unknown>, 'localRelationships'),
    ];

    it.each(Object.entries(locales))('has all local relationship keys in %s', (_path, locale) => {
        for (const dotted of requiredKeys) {
            const value = dotted
                .split('.')
                .reduce<unknown>(
                    (acc, part) =>
                        acc && typeof acc === 'object'
                            ? (acc as Record<string, unknown>)[part]
                            : undefined,
                    locale,
                );
            expect(typeof value, `Missing key ${dotted}`).toBe('string');
            expect((value as string).length, `Empty key ${dotted}`).toBeGreaterThan(0);
        }
    });
});
