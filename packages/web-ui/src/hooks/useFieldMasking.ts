import {useCallback} from 'react';
import {useSettings} from '@/hooks/useSettings';
import {DEFAULT_MASKING_PATTERNS, isFieldMasked} from '@/utils/columnMasking';

/** Whether the field called `name` at the dotted `path` of a document renders masked. */
export type IsFieldMasked = (name: string, path: string) => boolean;

/**
 * The sensitive-column masking setting (#485) for the fields of a document, nested ones
 * included. `useMaskedColumns` is the same for the columns of a grid.
 */
export function useFieldMasking(
    tableName: string | null | undefined,
    connectionId: string | null | undefined,
): IsFieldMasked {
    const {settings} = useSettings();
    const enabled = settings.columnMaskingEnabled ?? true;
    const patterns = settings.columnMaskingPatterns ?? DEFAULT_MASKING_PATTERNS;
    const overrides = settings.columnMaskingOverrides;
    return useCallback(
        (name, path) =>
            isFieldMasked(name, path, tableName, connectionId, {enabled, patterns, overrides}),
        [enabled, patterns, overrides, tableName, connectionId],
    );
}
