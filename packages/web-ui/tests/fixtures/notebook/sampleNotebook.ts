import type {NotebookState} from '@/types/notebook';

/** The issue's example: an introduction, two SQL queries and a conclusion. */
export const SAMPLE_NOTEBOOK: NotebookState = {
    params: [{name: 'min_total', value: '100'}],
    cells: [
        {
            id: 'cell_intro',
            type: 'markdown',
            content: '# Invoice review\n\nInvoices without a customer, and the large ones.',
        },
        {
            id: 'cell_orphans',
            type: 'sql',
            content:
                'SELECT i.id, i.total\nFROM invoices i\nLEFT JOIN customers c ON c.id = i.customer_id\nWHERE c.id IS NULL',
            result: {columns: ['id', 'total'], rows: [[7, 120]], affected_rows: 0},
        },
        {
            id: 'cell_large',
            type: 'sql',
            content: 'SELECT * FROM {{cell_2}}\nWHERE total > @min_total',
        },
        {
            id: 'cell_end',
            type: 'markdown',
            content: 'Café notes: check the 東京 branch first.',
        },
    ],
};
