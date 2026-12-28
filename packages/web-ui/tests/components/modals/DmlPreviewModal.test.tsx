import {render, screen} from '@testing-library/react';
import {describe, expect, it, vi} from 'vitest';
import type {DmlPreview} from '@/api/contract';
import {DmlPreviewModal} from '@/components/modals/DmlPreviewModal';

vi.mock('react-i18next', () => ({
    useTranslation: () => ({
        t: (key: string, options?: Record<string, unknown>) =>
            options ? `${key} ${JSON.stringify(options)}` : key,
        i18n: {language: 'en'},
    }),
}));

function show(overrides: Partial<DmlPreview> = {}) {
    const preview = {
        kind: 'update',
        target: '"orders"',
        sourceSql: 'UPDATE orders SET status = 1',
        connectionId: 'connection-1',
        schema: null,
        database: null,
        previewSql: 'SELECT 1',
        assignedColumns: ['status'],
        hasFilter: true,
        limit: 100,
        matchedRows: 1234,
        truncated: true,
        computedAt: '2026-12-17T10:00:05Z',
        triggers: 0,
        rules: 0,
        rowSecurity: false,
        result: {
            columns: ['status (current)', 'status (proposed)'],
            rows: [[null, 1]],
            affected_rows: 0,
        },
        ...overrides,
    } as DmlPreview;
    render(
        <DmlPreviewModal isOpen onClose={vi.fn()} preview={preview} error={null} loading={false} />,
    );
}

describe('DmlPreviewModal', () => {
    it('shows the exact count beside the size of the sample', () => {
        show();
        expect(screen.getByText('editor.dmlPreview.matched {"rows":"1,234"}')).toBeInTheDocument();
        expect(
            screen.getByText('editor.dmlPreview.showing {"shown":"100","matched":"1,234"}'),
        ).toBeInTheDocument();
        expect(screen.getByRole('table')).toHaveTextContent('NULL');
    });

    it('leaves the sample size out when every matching row is shown', () => {
        show({matchedRows: 1, truncated: false});
        expect(screen.getByText('editor.dmlPreview.matched {"rows":"1"}')).toBeInTheDocument();
        expect(screen.queryByText(/editor\.dmlPreview\.showing/)).not.toBeInTheDocument();
    });

    it('says proposed values are not converted, for an UPDATE only', () => {
        show();
        expect(screen.getByText('editor.dmlPreview.notConverted')).toBeInTheDocument();
    });

    it('has no note about proposed values for a DELETE', () => {
        show({kind: 'delete', assignedColumns: []});
        expect(screen.queryByText('editor.dmlPreview.notConverted')).not.toBeInTheDocument();
    });

    it('warns when row-level security applies', () => {
        show({rowSecurity: true});
        expect(
            screen.getByText('editor.dmlPreview.rowSecurity {"target":"\\"orders\\""}'),
        ).toBeInTheDocument();
    });
});
