import type {QueryResult} from '@/types/editor';
import {
    classifyResultColumns,
    getChartTypeUnavailableReason,
    getChartUnavailableReason,
    MAX_CHART_SERIES,
    RESULT_CHART_TYPES,
    ROW_NUMBER,
    type ResultChartConfig,
    type ResultChartType,
} from './resultChart';

/** Row values stay in the grid. The model chooses indexed columns, including duplicate names. */
export function chartColumns(result: QueryResult) {
    const kinds = classifyResultColumns(result);
    return result.columns.map((name, index) => ({index, name, kind: kinds[index]}));
}

export function parseChartReply(
    response: string,
    result: QueryResult,
): ResultChartConfig | string | null {
    const text = response.trim();
    const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(text);
    let parsed: unknown;
    try {
        parsed = JSON.parse(fenced?.[1] ?? text);
    } catch {
        return null;
    }
    if (!parsed || typeof parsed !== 'object') return null;
    if ('error' in parsed && typeof parsed.error === 'string') return parsed.error.trim() || null;
    if (!('type' in parsed && 'labelIndex' in parsed && 'valueIndices' in parsed)) return null;
    const {type, labelIndex, valueIndices} = parsed;
    if (
        !RESULT_CHART_TYPES.includes(type as ResultChartType) ||
        typeof labelIndex !== 'number' ||
        !Number.isInteger(labelIndex) ||
        labelIndex < ROW_NUMBER ||
        labelIndex >= result.columns.length ||
        !Array.isArray(valueIndices) ||
        !valueIndices.length ||
        valueIndices.length > MAX_CHART_SERIES ||
        new Set(valueIndices).size !== valueIndices.length ||
        getChartUnavailableReason(result)
    )
        return null;
    const kinds = classifyResultColumns(result);
    if (
        !valueIndices.every(
            (i: unknown): i is number =>
                typeof i === 'number' &&
                Number.isInteger(i) &&
                i !== labelIndex &&
                kinds[i] === 'numeric',
        )
    )
        return null;
    const config = {
        type: type as ResultChartType,
        labelIndex,
        valueIndices,
        columns: result.columns,
    };
    return getChartTypeUnavailableReason(config.type, config, result) ? null : config;
}
