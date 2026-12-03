import {describe, expect, it, vi} from 'vitest';
import type {TFunction} from 'i18next';
import {importWarningText} from '@/utils/importWarnings';

describe('importWarningText', () => {
    it('shows the English message of a warning without a code', () => {
        const t = vi.fn();
        expect(
            importWarningText(
                {message: 'Database driver "x" is not installed'},
                t as unknown as TFunction,
            ),
        ).toBe('Database driver "x" is not installed');
        expect(t).not.toHaveBeenCalled();
    });

    it('translates a coded warning with its parameters and the message as fallback', () => {
        const t = vi.fn(() => 'translated');
        const text = importWarningText(
            {message: 'English', code: 'k8sResourceTypeUnsupported', params: {kind: 'Job'}},
            t as unknown as TFunction,
        );
        expect(text).toBe('translated');
        expect(t).toHaveBeenCalledWith(
            'connections.importFromApp.warnings.k8sResourceTypeUnsupported',
            {
                kind: 'Job',
                defaultValue: 'English',
            },
        );
    });
});
