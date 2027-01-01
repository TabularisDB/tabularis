import {describe, expect, it} from 'vitest';
import {chartColumns, parseChartReply} from '@/utils/aiResultChart';

const result = {
    columns: ['id', 'id'],
    rows: [
        ['A', 234],
        ['B', 567],
    ],
    affected_rows: 0,
};
const valid = {type: 'bar', labelIndex: 0, valueIndices: [1]};

describe('AI result charts', () => {
    it('identifies repeated column names by index and exposes only their kinds', () => {
        expect(chartColumns(result)).toEqual([
            {index: 0, name: 'id', kind: 'text'},
            {index: 1, name: 'id', kind: 'numeric'},
        ]);
        expect(parseChartReply('```json\n' + JSON.stringify(valid) + '\n```', result)).toEqual({
            ...valid,
            columns: result.columns,
        });
    });

    it.each([
        null,
        'not json',
        [],
        {...valid, type: 'unknown'},
        {...valid, type: 'scatter'},
        {...valid, labelIndex: 2},
        {...valid, labelIndex: -2},
        {...valid, valueIndices: []},
        {...valid, valueIndices: [0]},
        {...valid, valueIndices: ['1']},
        {...valid, valueIndices: [1, 1]},
    ])('rejects unusable chart specifications', (input) => {
        expect(parseChartReply(JSON.stringify(input), result)).toBeNull();
    });

    it('can report that the requested series is missing without drawing a different chart', () => {
        expect(parseChartReply('{"error":"Missing monthly totals"}', result)).toBe(
            'Missing monthly totals',
        );
    });
});
