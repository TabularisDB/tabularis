import {describe, it, expect, vi} from 'vitest';
import {fireEvent, render, screen} from '@testing-library/react';
import {LazyResultMap} from '@/components/ui/LazyResultMap';
import type {QueryResult} from '@/types/editor';

// The first chunk load fails, as an offline or stale bundle would; later ones work.
const load = vi.hoisted(() => ({calls: 0}));
vi.mock('@/components/ui/loadResultMap', () => ({
    loadResultMap: () => {
        load.calls++;
        if (load.calls === 1) return Promise.reject(new Error('chunk failed'));
        return Promise.resolve({
            ResultMap: ({result}: {result: QueryResult}) => (
                <div data-testid="result-map">{result.columns.join(',')}</div>
            ),
        });
    },
}));

const result: QueryResult = {
    columns: ['region', 'revenue'],
    rows: [['North', 100]],
    affected_rows: 0,
};

describe('LazyResultMap load failure', () => {
    it('shows the failure in place and loads the map on retry', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const onShowGrid = vi.fn();
        render(
            <LazyResultMap
                result={result}
                columns={null}
                onColumnsChange={vi.fn()}
                onShowRow={vi.fn()}
                onShowGrid={onShowGrid}
            />,
        );

        expect(await screen.findByRole('alert')).toHaveTextContent('editor.resultMap.loadFailed');
        fireEvent.click(screen.getByRole('button', {name: 'editor.resultChart.showGrid'}));
        expect(onShowGrid).toHaveBeenCalledOnce();

        fireEvent.click(screen.getByRole('button', {name: 'editor.resultChart.retry'}));
        expect(await screen.findByTestId('result-map')).toHaveTextContent('region,revenue');
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        expect(load.calls).toBe(2);
    });
});
