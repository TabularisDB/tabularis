import {useTranslation} from 'react-i18next';
import type {Pagination} from '@/types/editor';
import {loadedRowRange} from '@/utils/pagination';

interface RowRangeLabelProps {
    pagination?: Pagination | null;
    rowCount: number;
}

/** Status text for a result: "Rows 1–100 of 5,000", or the plain row count. */
export function RowRangeLabel({pagination, rowCount}: RowRangeLabelProps) {
    const {t} = useTranslation();
    const range = pagination
        ? loadedRowRange(pagination.page, pagination.page_size, rowCount)
        : null;

    if (!pagination || !range) return <>{t('editor.rowsRetrieved', {count: rowCount})}</>;

    const from = range.from.toLocaleString();
    const to = range.to.toLocaleString();
    if (pagination.total_rows === null) return <>{t('editor.rowsRange', {from, to})}</>;
    return (
        <>{t('editor.rowsRangeOf', {from, to, total: pagination.total_rows.toLocaleString()})}</>
    );
}
