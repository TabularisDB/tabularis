import {useTranslation} from 'react-i18next';
import type {DmlPreview} from '@/api/contract';

interface DmlPreviewTableProps {
    preview: DmlPreview;
}

/** The sample rows of a preview, with the current and proposed values of an UPDATE. */
export function DmlPreviewTable({preview}: DmlPreviewTableProps) {
    const {t} = useTranslation();
    if (preview.result.rows.length === 0) {
        return <p className="text-sm text-secondary">{t('editor.dmlPreview.empty')}</p>;
    }
    return (
        <div className="space-y-1">
            <div dir="ltr" className="overflow-auto border border-default rounded max-h-[40vh]">
                <table className="min-w-full text-xs font-mono border-collapse">
                    <thead className="bg-surface-secondary sticky top-0">
                        <tr>
                            {preview.result.columns.map((column, index) => (
                                <th
                                    key={`${column}-${index}`}
                                    scope="col"
                                    className={headerClass(preview, index)}
                                >
                                    {column}
                                </th>
                            ))}
                        </tr>
                    </thead>
                    <tbody>
                        {preview.result.rows.map((row, rowIndex) => (
                            <tr
                                key={rowIndex}
                                className="border-t border-default odd:bg-elevated even:bg-surface-secondary/40"
                            >
                                {preview.result.columns.map((column, colIndex) => (
                                    <td
                                        key={`${rowIndex}-${column}-${colIndex}`}
                                        className={cellClass(preview, colIndex, row[colIndex])}
                                    >
                                        <bdi>{formatCell(row[colIndex])}</bdi>
                                    </td>
                                ))}
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
            {preview.kind === 'update' && (
                <p className="text-xs text-muted">{t('editor.dmlPreview.notConverted')}</p>
            )}
        </div>
    );
}

function formatCell(value: unknown): string {
    if (value === null || value === undefined) return 'NULL';
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    return JSON.stringify(value);
}

function isAssignedPair(preview: DmlPreview, index: number): 'current' | 'proposed' | null {
    if (preview.kind !== 'update') return null;
    const assigned = preview.assignedColumns.length * 2;
    if (index >= assigned) return null;
    return index % 2 === 0 ? 'current' : 'proposed';
}

function headerClass(preview: DmlPreview, index: number): string {
    const kind = isAssignedPair(preview, index);
    const base =
        'text-start font-medium text-secondary px-3 py-2 whitespace-nowrap border-e border-default last:border-e-0';
    if (kind === 'current') return `${base} bg-surface-tertiary`;
    if (kind === 'proposed') return `${base} bg-accent-primary/10 text-primary`;
    return base;
}

function cellClass(preview: DmlPreview, index: number, value: unknown): string {
    const kind = isAssignedPair(preview, index);
    const nullish = value === null || value === undefined;
    const base =
        'px-3 py-1.5 whitespace-nowrap border-e border-default last:border-e-0 text-primary';
    const muted = nullish ? ' text-muted italic' : '';
    if (kind === 'proposed') return `${base}${muted} bg-accent-primary/5`;
    return `${base}${muted}`;
}
