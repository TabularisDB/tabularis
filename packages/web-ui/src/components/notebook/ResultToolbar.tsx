import {useTranslation} from 'react-i18next';
import {Download} from 'lucide-react';
import type {QueryResult} from '@/types/editor';
import {exportShortensBlobs, formatResultForExport} from '@/utils/resultExport';
import {usePlatformCapabilities} from '@/hooks/usePlatformCapabilities';
import {downloadTextFile} from '@/utils/fileDownloads';
import {useAlert} from '@/hooks/useAlert';
import {useSettings} from '@/hooks/useSettings';

interface ResultToolbarProps {
    result: QueryResult;
    executionTime?: number | null;
}

/**
 * Row-count / timing summary plus CSV/JSON export buttons, rendered inside the
 * result section header.
 */
export function ResultToolbar({result, executionTime}: ResultToolbarProps) {
    const {t} = useTranslation();
    const platform = usePlatformCapabilities();
    const {showAlert} = useAlert();
    const {settings} = useSettings();

    const handleExport = async (format: 'csv' | 'json') => {
        try {
            const downloaded = await downloadTextFile(platform, {
                fileName: `result.${format}`,
                // Same formatter as the editor export, so a notebook cell and the editor
                // write identical files (NULL sentinel, JSON values, CSV delimiter).
                contents: formatResultForExport(result, format, settings.csvDelimiter ?? ','),
                mimeType: format === 'json' ? 'application/json' : 'text/csv',
                filters: [{name: format.toUpperCase(), extensions: [format]}],
            });
            if (!downloaded) return;
            if (exportShortensBlobs(result.rows, format)) {
                showAlert(t('editor.exportShortenedBlobsWarning'), {kind: 'warning'});
                return;
            }
            showAlert(t('editor.notebook.resultExportSuccess'), {kind: 'info'});
        } catch (e) {
            console.error(`${format.toUpperCase()} export failed:`, e);
            showAlert(t('editor.notebook.exportError'), {kind: 'error'});
        }
    };

    return (
        <>
            <span className="min-w-0 max-w-full wrap-anywhere">
                {t('editor.notebook.cellResult', {
                    count: result.rows.length,
                    time: executionTime != null ? Math.round(executionTime) : '—',
                })}
            </span>
            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-0.5">
                <button
                    type="button"
                    onClick={() => handleExport('csv')}
                    className="p-1 text-muted hover:text-secondary hover:bg-surface-secondary rounded transition-colors"
                    title={t('editor.notebook.exportCsv')}
                >
                    <span className="flex items-center gap-0.5">
                        <Download size={12} />
                        <span className="text-[9px]">CSV</span>
                    </span>
                </button>
                <button
                    type="button"
                    onClick={() => handleExport('json')}
                    className="p-1 text-muted hover:text-secondary hover:bg-surface-secondary rounded transition-colors"
                    title={t('editor.notebook.exportJson')}
                >
                    <span className="flex items-center gap-0.5">
                        <Download size={12} />
                        <span className="text-[9px]">JSON</span>
                    </span>
                </button>
            </div>
        </>
    );
}
