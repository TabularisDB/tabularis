import {useRef} from 'react';
import {useTranslation} from 'react-i18next';
import {RotateCcw, X} from 'lucide-react';
import {useNotebookPanelEscape} from '@/hooks/useNotebookPanelEscape';
import type {CellExecutionEntry} from '@/types/notebook';

interface CellHistoryPanelProps {
    history: CellExecutionEntry[];
    onRestore: (index: number) => void;
    onClose: (restoreFocus: boolean) => void;
}

function formatTimestamp(ts: number): string {
    const date = new Date(ts);
    return date.toLocaleTimeString(undefined, {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
    });
}

function HistoryEntry({
    entry,
    index,
    onRestore,
}: {
    entry: CellExecutionEntry;
    index: number;
    onRestore: () => void;
}) {
    const {t} = useTranslation();
    const isError = !!entry.error;
    const restore = t('editor.notebook.restoreExecution', {number: index + 1});

    return (
        <div className="flex items-start gap-2 px-2 py-1.5 hover:bg-surface-secondary rounded transition-colors group">
            <div className="flex-1 min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[10px] text-muted">
                        {formatTimestamp(entry.timestamp)}
                    </span>
                    {entry.executionTime != null && (
                        <span className="text-[10px] text-muted">
                            {Math.round(entry.executionTime)}ms
                        </span>
                    )}
                    {isError && (
                        <span className="text-[10px] text-accent-error font-semibold">
                            {t('common.error')}
                        </span>
                    )}
                    {!isError && entry.result && (
                        <span className="text-[10px] text-accent-success">
                            {t('editor.rowCount', {total: entry.result.rows.length})}
                        </span>
                    )}
                </div>
                <pre className="text-[10px] text-secondary font-mono truncate mt-0.5">
                    {entry.query}
                </pre>
            </div>
            <button
                type="button"
                onClick={onRestore}
                className="notebook-reveal p-1 text-muted hover:text-accent rounded transition-colors opacity-0 group-hover:opacity-100 focus-visible:opacity-100 shrink-0 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                aria-label={restore}
                title={restore}
            >
                <RotateCcw size={12} />
            </button>
        </div>
    );
}

export function CellHistoryPanel({history, onRestore, onClose}: CellHistoryPanelProps) {
    const {t} = useTranslation();
    const panel = useRef<HTMLDivElement>(null);
    useNotebookPanelEscape(true, () => onClose(!!panel.current?.contains(document.activeElement)));

    return (
        <div
            ref={panel}
            role="region"
            aria-label={t('editor.notebook.executionHistory')}
            className="notebook-cell-history border-t border-default bg-elevated"
        >
            <div className="flex items-center justify-between px-3 py-1.5">
                <span className="text-[10px] text-muted font-semibold uppercase">
                    {t('editor.notebook.executionHistory')} ({history.length})
                </span>
                <button
                    type="button"
                    onClick={() => onClose(true)}
                    aria-label={t('common.close')}
                    className="p-0.5 text-muted hover:text-secondary rounded transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                >
                    <X size={12} />
                </button>
            </div>
            <div className="max-h-[200px] overflow-auto px-1 pb-2">
                {history.length === 0 ? (
                    <p className="text-[10px] text-muted px-2 py-1">
                        {t('editor.notebook.noHistory')}
                    </p>
                ) : (
                    history.map((entry, index) => (
                        <HistoryEntry
                            key={entry.timestamp}
                            entry={entry}
                            index={index}
                            onRestore={() => onRestore(index)}
                        />
                    ))
                )}
            </div>
        </div>
    );
}
