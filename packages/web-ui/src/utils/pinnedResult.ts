import type {QueryResult} from '@/types/editor';
import {MASKED_PLACEHOLDER} from '@/utils/columnMasking';

/**
 * A read-only copy of a query tab's result, kept so a later run can be compared
 * with it (#1869). It lives in memory only and is never saved with the tab.
 */
export interface PinnedResult {
    columns: string[];
    rows: unknown[][];
    /** When the copy was taken, in milliseconds since the epoch. */
    capturedAt: number;
    /** The page the rows came from, when the result was paginated. */
    page: number | null;
    /** More rows existed than were loaded, so the copy holds only part of them. */
    truncated: boolean;
    /** Columns whose values were left out because masking protected them. */
    maskedColumns: number[];
    connectionId: string;
    /** The table the result came from, so masking overrides keep applying. */
    tableName: string | null;
}

/** Upper bound for one pinned copy, estimated from the values it holds. */
export const PINNED_RESULT_MAX_BYTES = 32 * 1024 * 1024;

export type PinUnavailableReason = 'loading' | 'noColumns' | 'tooLarge';

// Rough in-memory size of what a cell points at, beyond its own slot: strings
// as UTF-16, other objects by their serialized length, scalars nothing extra.
// Good enough to keep a copy bounded.
function estimatePayloadBytes(value: unknown): number {
    if (typeof value === 'string') return value.length * 2;
    if (value === null || typeof value !== 'object') return 0;
    if (ArrayBuffer.isView(value)) return value.byteLength;
    try {
        return (JSON.stringify(value)?.length ?? 0) * 2;
    } catch {
        return 0;
    }
}

/** Estimated size of the rows, stopping once it passes `limit`. */
export function estimateRowsBytes(
    rows: readonly unknown[][],
    skipColumns: ReadonlySet<number>,
    limit = PINNED_RESULT_MAX_BYTES,
): number {
    let total = 0;
    for (const row of rows) {
        total += 16;
        for (let index = 0; index < row.length; index++) {
            // Every cell takes an array slot in the copy, an empty string included.
            total += 8;
            if (!skipColumns.has(index)) total += estimatePayloadBytes(row[index]);
        }
        if (total > limit) return total;
    }
    return total;
}

/** Why the result cannot be pinned right now, or null when it can. */
export function getPinUnavailableReason(
    result: QueryResult | null | undefined,
    isLoading: boolean,
    maskedColumns: ReadonlySet<number>,
): PinUnavailableReason | null {
    if (isLoading) return 'loading';
    if (!result || result.columns.length === 0) return 'noColumns';
    if (estimateRowsBytes(result.rows, maskedColumns) > PINNED_RESULT_MAX_BYTES) {
        return 'tooLarge';
    }
    return null;
}

/**
 * Copies the loaded rows of `result`. Values of masked columns are not copied
 * at all, so a value revealed in the live grid can never end up in the pin.
 */
export function createPinnedResult(
    result: QueryResult,
    maskedColumns: ReadonlySet<number>,
    {
        connectionId,
        tableName = null,
        capturedAt = Date.now(),
    }: {connectionId: string; tableName?: string | null; capturedAt?: number},
): PinnedResult {
    const masked = [...maskedColumns].filter((index) => index < result.columns.length);
    return {
        columns: [...result.columns],
        rows: result.rows.map((row) =>
            masked.length === 0
                ? row.slice()
                : row.map((value, index) =>
                      maskedColumns.has(index) ? MASKED_PLACEHOLDER : value,
                  ),
        ),
        capturedAt,
        page: result.pagination?.page ?? null,
        truncated:
            !!result.truncated ||
            !!result.pagination?.has_more ||
            (result.pagination?.page ?? 1) > 1,
        maskedColumns: masked.sort((a, b) => a - b),
        connectionId,
        tableName,
    };
}
