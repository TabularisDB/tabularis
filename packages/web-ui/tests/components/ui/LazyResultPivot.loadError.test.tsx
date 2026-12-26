import {describe, it, expect, vi} from 'vitest';
import {fireEvent, render, screen} from '@testing-library/react';
import {LazyResultPivot} from '@/components/ui/LazyResultPivot';
import type {QueryResult} from '@/types/editor';

// The first chunk load fails, as an offline or stale bundle would; later ones work.
const load = vi.hoisted(() => ({calls: 0}));
vi.mock('@/components/ui/loadResultPivot', () => ({
    loadResultPivot: () => {
        load.calls++;
        if (load.calls === 1) return Promise.reject(new Error('chunk failed'));
        return Promise.resolve({
            ResultPivot: ({result}: {result: QueryResult}) => (
                <div data-testid="result-pivot">{result.columns.join(',')}</div>
            ),
        });
    },
}));

const result: QueryResult = {
    columns: ['region', 'revenue'],
    rows: [['North', 100]],
    affected_rows: 0,
};

describe('LazyResultPivot load failure', () => {
    it('shows the failure in place and loads the pivot view on retry', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const onShowGrid = vi.fn();
        render(
            <LazyResultPivot
                result={result}
                snapshot={null}
                onSnapshotChange={vi.fn()}
                onShowGrid={onShowGrid}
            />,
        );

        expect(await screen.findByRole('alert')).toHaveTextContent('editor.resultPivot.loadFailed');
        fireEvent.click(screen.getByRole('button', {name: 'editor.resultChart.showGrid'}));
        expect(onShowGrid).toHaveBeenCalledOnce();

        fireEvent.click(screen.getByRole('button', {name: 'editor.resultChart.retry'}));
        expect(await screen.findByTestId('result-pivot')).toHaveTextContent('region,revenue');
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        expect(load.calls).toBe(2);
    });
});
