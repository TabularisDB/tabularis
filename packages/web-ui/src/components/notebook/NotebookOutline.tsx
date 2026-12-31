import {useState, useMemo, useRef} from 'react';
import {useTranslation} from 'react-i18next';
import {
    List,
    ChevronDown,
    Sparkles,
    Loader2,
    Search,
    X,
    AlertCircle,
    CheckCircle2,
    PowerOff,
    Ban,
} from 'lucide-react';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import type {NotebookCell} from '@/types/notebook';
import type {DialectInput} from '@/utils/sqlSplitter';
import {
    extractOutline,
    filterOutlineEntries,
    filterOutlineNeedsAttention,
    getUnnamedCellsWithContent,
    type SqlCellExecutionStatus,
} from '@/utils/notebookOutline';
import {useSettings} from '@/hooks/useSettings';

interface NotebookOutlineProps {
    cells: NotebookCell[];
    /** The connection's SQL syntax, for which cell references are code. */
    dialect?: DialectInput;
    onScrollToCell: (cellId: string) => void;
    onClose?: () => void;
    closeRef?: React.Ref<HTMLButtonElement>;
    onCellNameGenerated?: (cellId: string, name: string) => void;
}

function OutlineAiButton({
    cells,
    onCellNameGenerated,
}: {
    cells: NotebookCell[];
    onCellNameGenerated: (cellId: string, name: string) => void;
}) {
    const {t} = useTranslation();
    const {settings} = useSettings();
    const client = useTabularisClient();
    const [isGenerating, setIsGenerating] = useState(false);

    const unnamed = getUnnamedCellsWithContent(cells);
    if (!settings.aiEnabled || !settings.aiProvider || unnamed.length === 0) return null;

    const handleClick = async (e: React.MouseEvent) => {
        e.stopPropagation();
        const provider = settings.aiProvider;
        if (isGenerating || !provider) return;
        setIsGenerating(true);
        try {
            for (const cell of unnamed) {
                try {
                    const name = await client.call('generate_cell_name', {
                        req: {
                            provider,
                            model: settings.aiModel || '',
                            query: cell.content,
                        },
                    });
                    onCellNameGenerated(cell.id, name.trim());
                } catch (e) {
                    console.error(`Failed to generate name for cell ${cell.id}:`, e);
                }
            }
        } finally {
            setIsGenerating(false);
        }
    };

    return (
        <button
            type="button"
            onClick={handleClick}
            aria-label={t('editor.notebook.aiGenerateOutlineNames')}
            className="p-0.5 text-muted hover:text-accent-secondary transition-colors rounded"
            title={t('editor.notebook.aiGenerateOutlineNames')}
        >
            {isGenerating ? <Loader2 size={10} className="animate-spin" /> : <Sparkles size={10} />}
        </button>
    );
}

function CellTypeBadge({cellType}: {cellType: 'sql' | 'markdown'}) {
    if (cellType === 'sql') {
        return <span className="text-accent-success me-1">SQL</span>;
    }
    return <span className="text-accent me-1">MD</span>;
}

function SqlStatusIndicator({status}: {status?: SqlCellExecutionStatus}) {
    const {t} = useTranslation();
    if (!status || status === 'idle') return null;

    if (status === 'running') {
        return (
            <span
                className="inline-flex items-center ms-auto ps-1 text-muted shrink-0"
                title={t('editor.notebook.statusRunning')}
                role="img"
                aria-label={t('editor.notebook.statusRunning')}
            >
                <Loader2 size={11} className="animate-spin" aria-hidden="true" />
            </span>
        );
    }

    if (status === 'disabled') {
        return (
            <span
                className="inline-flex items-center ms-auto ps-1 text-muted shrink-0"
                title={t('editor.notebook.statusDisabled')}
                role="img"
                aria-label={t('editor.notebook.statusDisabled')}
            >
                <PowerOff size={11} aria-hidden="true" />
            </span>
        );
    }

    if (status === 'blocked') {
        return (
            <span
                className="inline-flex items-center ms-auto ps-1 text-accent-warning shrink-0"
                title={t('editor.notebook.statusBlocked')}
                role="img"
                aria-label={t('editor.notebook.statusBlocked')}
            >
                <Ban size={11} aria-hidden="true" />
            </span>
        );
    }

    if (status === 'failed') {
        return (
            <span
                className="inline-flex items-center ms-auto ps-1 text-accent-error shrink-0"
                title={t('editor.notebook.statusFailed')}
                role="img"
                aria-label={t('editor.notebook.statusFailed')}
            >
                <AlertCircle size={11} aria-hidden="true" />
            </span>
        );
    }

    if (status === 'has_output') {
        return (
            <span
                className="inline-flex items-center ms-auto ps-1 text-muted shrink-0"
                title={t('editor.notebook.statusOutputAvailable')}
                role="img"
                aria-label={t('editor.notebook.statusOutputAvailable')}
            >
                <CheckCircle2 size={11} aria-hidden="true" />
            </span>
        );
    }

    return null;
}

export function NotebookOutline({
    cells,
    dialect,
    onScrollToCell,
    onClose,
    closeRef,
    onCellNameGenerated,
}: NotebookOutlineProps) {
    const {t} = useTranslation();
    const searchInputRef = useRef<HTMLInputElement>(null);
    const entries = useMemo(() => extractOutline(cells, dialect), [cells, dialect]);
    const [isCollapsed, setIsCollapsed] = useState(false);
    const [searchQuery, setSearchQuery] = useState('');

    const [needsAttentionOnly, setNeedsAttentionOnly] = useState(false);

    const filteredEntries = useMemo(() => {
        const searched = filterOutlineEntries(entries, searchQuery);
        return needsAttentionOnly ? filterOutlineNeedsAttention(searched) : searched;
    }, [entries, searchQuery, needsAttentionOnly]);

    const handleClear = () => {
        setSearchQuery('');
        searchInputRef.current?.focus();
    };

    if (entries.length === 0) return null;

    return (
        <div className="notebook-outline mb-3 bg-base border border-default rounded-lg overflow-hidden">
            <div className="flex items-center bg-elevated border-b border-default">
                <button
                    type="button"
                    onClick={onClose ?? (() => setIsCollapsed((v) => !v))}
                    aria-label={onClose ? t('common.close') : undefined}
                    aria-expanded={onClose ? undefined : !isCollapsed}
                    ref={closeRef}
                    className="flex-1 flex items-center gap-1.5 px-3 py-1.5 hover:bg-base/40 transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus"
                >
                    {!onClose && (
                        <ChevronDown
                            size={12}
                            className={`text-muted transition-transform ${isCollapsed ? '-rotate-90 rtl:rotate-90' : ''}`}
                        />
                    )}
                    <List size={12} className="text-muted" />
                    <span className="text-[10px] font-semibold uppercase text-muted flex-1 text-start">
                        {t('editor.notebook.outline')}
                    </span>
                    {onClose && <X size={14} className="text-muted" />}
                </button>
                {onCellNameGenerated && (
                    <OutlineAiButton cells={cells} onCellNameGenerated={onCellNameGenerated} />
                )}
            </div>
            {(onClose || !isCollapsed) && (
                <div className="px-3 py-2 space-y-2">
                    <div className="relative flex items-center">
                        <Search
                            size={11}
                            className="absolute start-2 text-muted pointer-events-none"
                        />
                        <input
                            ref={searchInputRef}
                            autoCorrect="off"
                            autoCapitalize="off"
                            autoComplete="off"
                            spellCheck={false}
                            type="text"
                            value={searchQuery}
                            onChange={(e) => setSearchQuery(e.target.value)}
                            onKeyDown={(e) => {
                                if (e.key === 'Escape' && searchQuery) {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    setSearchQuery('');
                                }
                            }}
                            placeholder={t('editor.notebook.filterOutline')}
                            aria-label={t('editor.notebook.filterOutline')}
                            className="w-full bg-surface-secondary text-xs text-secondary placeholder:text-muted rounded ps-6 pe-6 py-1 border border-default focus:outline-none focus:border-focus/50"
                        />
                        {searchQuery && (
                            <button
                                type="button"
                                onClick={handleClear}
                                aria-label={t('editor.notebook.clearOutlineFilter')}
                                className="absolute end-1.5 top-1/2 -translate-y-1/2 text-muted hover:text-primary p-0.5 rounded transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                            >
                                <X size={11} />
                            </button>
                        )}
                    </div>
                    <button
                        type="button"
                        aria-pressed={needsAttentionOnly}
                        onClick={() => setNeedsAttentionOnly((v) => !v)}
                        className={`flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus ${
                            needsAttentionOnly
                                ? 'border-accent-warning text-accent-warning'
                                : 'border-default text-muted hover:text-primary'
                        }`}
                    >
                        <AlertCircle size={10} aria-hidden="true" />
                        {t('editor.notebook.needsAttention')}
                    </button>
                    {filteredEntries.length === 0 ? (
                        <div className="py-2 text-center text-xs text-muted">
                            {needsAttentionOnly && entries.length > 0 && !searchQuery.trim()
                                ? t('editor.notebook.noAttentionEntries')
                                : t('editor.notebook.noOutlineMatches')}
                        </div>
                    ) : (
                        <div className="space-y-0.5">
                            {filteredEntries.map((entry, i) => (
                                <button
                                    key={`${entry.cellId}-${entry.cellIndex}-${i}`}
                                    type="button"
                                    onClick={() => onScrollToCell(entry.cellId)}
                                    className="flex items-center w-full text-start rtl:text-right text-xs text-secondary hover:text-primary transition-colors truncate"
                                    style={{paddingInlineStart: `${(entry.level - 1) * 12}px`}}
                                >
                                    <CellTypeBadge cellType={entry.cellType} />
                                    <span className="truncate flex-1">{entry.text}</span>
                                    {entry.cellType === 'sql' && (
                                        <SqlStatusIndicator status={entry.status} />
                                    )}
                                </button>
                            ))}
                        </div>
                    )}
                </div>
            )}
        </div>
    );
}
