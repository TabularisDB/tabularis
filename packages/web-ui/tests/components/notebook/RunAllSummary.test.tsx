import {fireEvent, render, screen} from '@testing-library/react';
import {describe, expect, it, vi} from 'vitest';
import {RunAllSummary} from '@/components/notebook/RunAllSummary';
import {createRunAllResult} from '@/utils/notebookRunAll';

vi.mock('react-i18next', () => ({
    useTranslation: () => ({
        t: (key: string, opts?: Record<string, unknown>) =>
            key === 'editor.notebook.execution.cell'
                ? `Cell #${opts?.number}`
                : key.startsWith('editor.notebook.rowCountCheck.') && opts
                  ? `${key} ${JSON.stringify(opts)}`
                  : key,
    }),
}));
vi.mock('lucide-react', () => vi.importActual('lucide-react'));

describe('RunAllSummary', () => {
    it('announces the counts and links a blocked consumer to its prerequisite', () => {
        const result = {
            ...createRunAllResult('affected', 3, 1),
            succeeded: 1,
            blocked: 1,
            blockedCells: [
                {
                    cellId: 'use',
                    cellIndex: 1,
                    prerequisite: {cellId: 'source', cellIndex: 0},
                },
            ],
        };
        const onScrollToCell = vi.fn();
        const onDismiss = vi.fn();
        const source = {id: 'source'};
        const consumer = {id: 'use'};
        const renderSummary = (cells: {id: string}[]) => (
            <RunAllSummary
                result={result}
                cells={cells}
                onDismiss={onDismiss}
                onScrollToCell={onScrollToCell}
            />
        );
        const view = render(renderSummary([source, consumer]));

        expect(screen.getByRole('status')).toHaveTextContent(/1\s+editor\.notebook\.blocked/);
        expect(screen.getByText('editor.notebook.execution.blockedBy')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', {name: 'Cell #2'}));
        expect(onScrollToCell).toHaveBeenLastCalledWith('use');
        fireEvent.click(screen.getByRole('button', {name: 'Cell #1'}));
        expect(onScrollToCell).toHaveBeenLastCalledWith('source');
        view.rerender(renderSummary([{id: 'other'}, consumer, source]));
        expect(screen.queryByRole('button', {name: 'Cell #1'})).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', {name: 'Cell #3'}));
        expect(onScrollToCell).toHaveBeenLastCalledWith('source');
        fireEvent.click(screen.getByRole('button', {name: 'common.dismiss'}));
        expect(onDismiss).toHaveBeenCalledOnce();
    });

    it('announces preflight problems separately from database failures', () => {
        const result = {
            ...createRunAllResult('all', 2, 2),
            preflightErrors: ['Cell #2 references itself.'],
        };
        render(<RunAllSummary result={result} cells={[]} onDismiss={vi.fn()} />);
        expect(screen.getByRole('alert')).toHaveTextContent('Cell #2 references itself.');
        expect(screen.getByRole('status')).toHaveTextContent(
            'editor.notebook.execution.preflightFailed',
        );
        expect(screen.getByRole('status')).toHaveTextContent('2 editor.notebook.skipped');
        expect(screen.getByRole('status')).not.toHaveTextContent('editor.notebook.failed');
    });

    it('counts row count checks apart from SQL failures and links the cells that did not pass', () => {
        const result = {
            ...createRunAllResult('all', 3, 3),
            succeeded: 3,
            skipped: 0,
            checks: [
                {
                    cellId: 'orphans',
                    cellIndex: 0,
                    check: {kind: 'zero'} as const,
                    verdict: {status: 'failed', observed: 2} as const,
                },
                {
                    cellId: 'some',
                    cellIndex: 1,
                    check: {kind: 'atLeastOne'} as const,
                    verdict: {status: 'passed', observed: 4} as const,
                },
                {
                    cellId: 'page',
                    cellIndex: 2,
                    check: {kind: 'exactly', count: 100} as const,
                    verdict: {status: 'inconclusive', reason: 'partial', observed: 100} as const,
                },
            ],
        };
        const onScrollToCell = vi.fn();
        render(
            <RunAllSummary
                result={result}
                cells={[{id: 'orphans'}, {id: 'some'}, {id: 'page'}]}
                onDismiss={vi.fn()}
                onScrollToCell={onScrollToCell}
            />,
        );
        const status = screen.getByRole('status');
        expect(status).toHaveTextContent('3 editor.notebook.succeeded');
        expect(status).not.toHaveTextContent('editor.notebook.failed');
        expect(status).toHaveTextContent(
            '"counts":"1 editor.notebook.rowCountCheck.summaryPassed, 1 editor.notebook.rowCountCheck.summaryFailed, 1 editor.notebook.rowCountCheck.summaryInconclusive"',
        );
        expect(
            screen.getByText('editor.notebook.rowCountCheck.failed {"observed":2,"expected":"0"}'),
        ).toBeInTheDocument();
        expect(
            screen.getByText(
                'editor.notebook.rowCountCheck.partial {"observed":100,"expected":"100"}',
            ),
        ).toBeInTheDocument();
        expect(screen.queryByText(/rowCountCheck\.passed /)).toBeNull();
        fireEvent.click(screen.getByRole('button', {name: 'Cell #1'}));
        expect(onScrollToCell).toHaveBeenCalledWith('orphans');
    });
});
