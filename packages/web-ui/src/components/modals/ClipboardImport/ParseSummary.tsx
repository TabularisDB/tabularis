import {Database, FileSpreadsheet, Loader2, Rows, Table2} from 'lucide-react';
import {useTranslation} from 'react-i18next';
import {Select} from '@/components/ui/Select';
import {FormatBadge} from './FormatBadge';
import type {ClipboardFormat} from '@/utils/clipboardParser';

interface ParseSummaryProps {
    format: ClipboardFormat;
    rowCount: number;
    columnCount: number;
    activeDriver: string | null;
    hasHeaderRow: boolean;
    onToggleHeader: (hasHeader: boolean) => void;
    sheets?: string[];
    selectedSheet?: string | null;
    onSelectSheet?: (sheet: string) => void;
    isLoadingSheet?: boolean;
}

export function ParseSummary({
    format,
    rowCount,
    columnCount,
    activeDriver,
    hasHeaderRow,
    onToggleHeader,
    sheets,
    selectedSheet,
    onSelectSheet,
    isLoadingSheet = false,
}: ParseSummaryProps) {
    const {t} = useTranslation();

    return (
        <div className="flex items-center gap-3 flex-wrap bg-base/60 border border-default rounded-lg px-3 py-2">
            <FormatBadge format={format} />
            {sheets && sheets.length > 0 && selectedSheet && onSelectSheet && (
                <div className="flex items-center gap-1.5 text-xs text-secondary">
                    <FileSpreadsheet size={13} className="text-accent shrink-0" />
                    <span className="text-muted shrink-0">{t('clipboardImport.sheetLabel')}:</span>
                    <div className="min-w-36 max-w-64">
                        <Select
                            ariaLabel={t('clipboardImport.sheetLabel')}
                            value={selectedSheet}
                            options={sheets}
                            onChange={onSelectSheet}
                            searchPlaceholder={t('common.search')}
                            noResultsLabel={t('common.noResults')}
                            searchable={sheets.length > 6}
                            disabled={isLoadingSheet}
                        />
                    </div>
                    {isLoadingSheet && (
                        <Loader2 size={13} className="animate-spin text-muted shrink-0" />
                    )}
                </div>
            )}
            <div className="flex items-center gap-1.5 text-xs text-secondary">
                <Table2 size={13} className="text-accent" />
                <span className="font-semibold text-primary">{columnCount}</span>
                <span className="text-muted">{t('clipboardImport.columnsLabel')}</span>
            </div>
            <div className="flex items-center gap-1.5 text-xs text-secondary">
                <Rows size={13} className="text-accent-success" />
                <span className="font-semibold text-primary">{rowCount}</span>
                <span className="text-muted">{t('clipboardImport.rowsLabel')}</span>
            </div>
            {activeDriver && (
                <div className="flex items-center gap-1.5 text-xs text-muted">
                    <Database size={13} />
                    <span className="font-mono uppercase">{activeDriver}</span>
                </div>
            )}
            <div className="ml-auto">
                <label className="flex items-center gap-2 text-xs text-secondary cursor-pointer select-none">
                    <input
                        type="checkbox"
                        checked={hasHeaderRow}
                        disabled={isLoadingSheet}
                        onChange={(e) => onToggleHeader(e.target.checked)}
                        className="accent-accent-primary"
                    />
                    {t('clipboardImport.firstRowHeader')}
                </label>
            </div>
        </div>
    );
}
