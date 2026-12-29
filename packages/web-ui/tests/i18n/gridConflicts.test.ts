import {describe, expect, it} from 'vitest';
import en from '@/i18n/locales/en.json';

const locales = import.meta.glob<{dataGrid: {conflict?: Record<string, string>}}>(
    '../../src/i18n/locales/*.json',
    {eager: true, import: 'default'},
);

function extractPlaceholders(value: string): string[] {
    return Array.from(value.matchAll(/\{\{(\w+)\}\}/g))
        .map((m) => m[1])
        .sort();
}

describe('i18n dataGrid.conflict keys', () => {
    const englishKeys = Object.keys(en.dataGrid.conflict);

    it('provides all conflict keys and preserves placeholders across every locale', () => {
        expect(englishKeys.length).toBeGreaterThan(0);

        for (const [path, bundle] of Object.entries(locales)) {
            const conflict = bundle.dataGrid?.conflict;
            expect(conflict, `${path} missing dataGrid.conflict`).toBeDefined();

            for (const key of englishKeys) {
                const localized = conflict?.[key];
                const english = en.dataGrid.conflict[key as keyof typeof en.dataGrid.conflict];
                expect(localized, `${path} missing dataGrid.conflict.${key}`).toBeTruthy();
                expect(
                    extractPlaceholders(localized!),
                    `${path} placeholder mismatch for dataGrid.conflict.${key}`,
                ).toEqual(extractPlaceholders(english));
                if (!path.endsWith('/en.json')) {
                    expect(localized, `${path} dataGrid.conflict.${key} not translated`).not.toBe(
                        english,
                    );
                }
            }
        }
    });
});
