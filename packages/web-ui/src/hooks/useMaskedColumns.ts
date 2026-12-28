import {useMemo} from 'react';
import {useSettings} from '@/hooks/useSettings';
import {DEFAULT_MASKING_PATTERNS, isColumnMasked} from '@/utils/columnMasking';

/**
 * Indexes of the columns the sensitive-column masking setting hides (#485),
 * by name pattern and by the connection's `table.column` overrides.
 */
export function useMaskedColumns(
    columns: readonly string[],
    tableName: string | null | undefined,
    connectionId: string | null | undefined,
): Set<number> {
    const {settings} = useSettings();
    const maskingEnabled = settings.columnMaskingEnabled ?? true;
    const maskingPatterns = settings.columnMaskingPatterns ?? DEFAULT_MASKING_PATTERNS;
    const maskingOverrides = settings.columnMaskingOverrides;
    return useMemo(() => {
        const masked = new Set<number>();
        if (!maskingEnabled) return masked;
        columns.forEach((colName, index) => {
            if (
                isColumnMasked(colName, tableName, connectionId, {
                    enabled: maskingEnabled,
                    patterns: maskingPatterns,
                    overrides: maskingOverrides,
                })
            ) {
                masked.add(index);
            }
        });
        return masked;
    }, [maskingEnabled, maskingPatterns, maskingOverrides, columns, tableName, connectionId]);
}
