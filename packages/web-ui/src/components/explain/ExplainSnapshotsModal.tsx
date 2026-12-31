import {memo, useState, useRef, useEffect, useId, useMemo} from 'react';
import {useTranslation} from 'react-i18next';
import {type ExplainSnapshot, formatCost, formatTime} from '@tabularis/explain';
import {Camera, Pin, PinOff, Trash2, X, Split, Calendar, Database, Search} from 'lucide-react';
import clsx from 'clsx';
import {Modal} from '@/components/ui/Modal';

interface ExplainSnapshotsModalProps {
    isOpen: boolean;
    onClose: () => void;
    snapshots: ExplainSnapshot[];
    currentBaselineId: string | null;
    onSelectBaseline: (snapshot: ExplainSnapshot) => void;
    onDeleteSnapshot: (id: string) => void;
    onTogglePinSnapshot: (id: string) => void;
    onSaveCurrent: (name: string) => void;
    canSaveCurrent: boolean;
}

export const ExplainSnapshotsModal = memo(
    ({
        isOpen,
        onClose,
        snapshots,
        currentBaselineId,
        onSelectBaseline,
        onDeleteSnapshot,
        onTogglePinSnapshot,
        onSaveCurrent,
        canSaveCurrent,
    }: ExplainSnapshotsModalProps) => {
        const {t} = useTranslation();
        const [newSnapshotName, setNewSnapshotName] = useState('');
        const [snapshotSearch, setSnapshotSearch] = useState('');
        const titleId = useId();
        const inputId = useId();
        const searchInputId = useId();
        const containerRef = useRef<HTMLDivElement>(null);
        const inputRef = useRef<HTMLInputElement>(null);
        const visibleSnapshots = useMemo(() => {
            const query = snapshotSearch.trim().toLowerCase();
            return query
                ? snapshots.filter((snapshot) => snapshot.name.toLowerCase().includes(query))
                : snapshots;
        }, [snapshots, snapshotSearch]);

        useEffect(() => {
            if (!isOpen) return;
            const previous = document.activeElement;
            const initial = inputRef.current ?? containerRef.current;
            initial?.focus();
            return () => {
                if (previous instanceof HTMLElement && previous.isConnected) {
                    previous.focus();
                }
            };
        }, [isOpen]);

        if (!isOpen) return null;

        const handleSave = (e: React.FormEvent) => {
            e.preventDefault();
            if (!canSaveCurrent) return;
            onSaveCurrent(newSnapshotName);
            setNewSnapshotName('');
        };

        return (
            <Modal isOpen={isOpen} onClose={onClose} closeOnBackdrop>
                {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- the dialog owns its Tab focus trap; the rule exempts <dialog> but not role="dialog" */}
                <div
                    ref={containerRef}
                    role="dialog"
                    aria-modal="true"
                    aria-labelledby={titleId}
                    tabIndex={-1}
                    className="bg-elevated border border-strong rounded-xl shadow-2xl w-full max-w-xl max-h-[85vh] flex flex-col overflow-hidden text-xs outline-none"
                    onKeyDown={(event) => {
                        if (event.key !== 'Tab') return;
                        const controls = Array.from(
                            containerRef.current?.querySelectorAll<HTMLElement>(
                                'button, input, select, textarea, a[href], [tabindex]',
                            ) ?? [],
                        ).filter(
                            (element) =>
                                element.tabIndex >= 0 &&
                                !element.matches(':disabled') &&
                                !element.closest('[hidden], [inert], [aria-hidden="true"]') &&
                                getComputedStyle(element).display !== 'none' &&
                                getComputedStyle(element).visibility !== 'hidden',
                        );
                        const first = controls[0];
                        const last = controls.at(-1);
                        if (!first) {
                            event.preventDefault();
                            return;
                        }
                        if (event.shiftKey && document.activeElement === first) {
                            event.preventDefault();
                            last?.focus();
                        } else if (!event.shiftKey && document.activeElement === last) {
                            event.preventDefault();
                            first.focus();
                        }
                    }}
                >
                    {/* Header */}
                    <div className="flex items-center justify-between px-4 py-3 border-b border-default bg-base/40">
                        <div className="flex items-center gap-2">
                            <Camera size={16} className="text-accent" />
                            <h2 id={titleId} className="font-semibold text-primary text-sm">
                                {t(
                                    'editor.visualExplain.snapshotsTitle',
                                    'Plan Snapshots & Baselines',
                                )}
                            </h2>
                        </div>
                        <button
                            type="button"
                            onClick={onClose}
                            className="p-1 rounded text-secondary hover:text-primary hover:bg-surface-secondary transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                            aria-label={t('common.close', 'Close')}
                            title={t('common.close', 'Close')}
                        >
                            <X size={16} />
                        </button>
                    </div>

                    {/* Save Current Snapshot Form */}
                    {canSaveCurrent && (
                        <form
                            onSubmit={handleSave}
                            className="flex gap-2 p-4 border-b border-default bg-surface/30"
                        >
                            <label htmlFor={inputId} className="sr-only">
                                {t('editor.visualExplain.snapshotNameLabel', 'Snapshot name')}
                            </label>
                            <input
                                id={inputId}
                                ref={inputRef}
                                type="text"
                                value={newSnapshotName}
                                onChange={(e) => setNewSnapshotName(e.target.value)}
                                placeholder={t(
                                    'editor.visualExplain.snapshotNamePlaceholder',
                                    'Enter snapshot name (e.g. Before index)...',
                                )}
                                className="flex-1 px-3 py-1.5 rounded bg-base border border-default text-primary placeholder:text-muted focus:outline-none focus:border-focus text-xs"
                            />
                            <button
                                type="submit"
                                className="px-3 py-1.5 rounded bg-accent-primary hover:bg-accent-primary/90 text-inverse font-medium transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                            >
                                {t('editor.visualExplain.saveSnapshot', 'Save Snapshot')}
                            </button>
                        </form>
                    )}

                    {/* Local snapshot search stays independent of the save-name field. */}
                    <div className="px-4 pt-4">
                        <label htmlFor={searchInputId} className="sr-only">
                            {t('editor.visualExplain.snapshotSearchPlaceholder')}
                        </label>
                        <div className="relative">
                            <Search
                                size={14}
                                aria-hidden="true"
                                className="pointer-events-none absolute start-3 top-1/2 -translate-y-1/2 text-muted"
                            />
                            <input
                                id={searchInputId}
                                type="search"
                                value={snapshotSearch}
                                onChange={(e) => setSnapshotSearch(e.target.value)}
                                placeholder={t('editor.visualExplain.snapshotSearchPlaceholder')}
                                className="h-9 w-full rounded border border-strong bg-base ps-9 pe-3 text-sm text-primary placeholder:text-muted focus:border-focus focus:outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                            />
                        </div>
                    </div>

                    {/* Snapshots List */}
                    <div className="flex-1 overflow-y-auto p-4 flex flex-col gap-2">
                        {snapshots.length === 0 ? (
                            <div className="flex flex-col items-center justify-center py-12 text-muted gap-2">
                                <Camera size={28} className="opacity-40" />
                                <span>
                                    {t(
                                        'editor.visualExplain.noSnapshots',
                                        'No plan snapshots saved yet.',
                                    )}
                                </span>
                            </div>
                        ) : visibleSnapshots.length === 0 ? (
                            <div className="flex flex-col items-center justify-center py-12 text-muted gap-2">
                                <Search size={28} className="opacity-40" aria-hidden="true" />
                                <span>{t('editor.visualExplain.noMatchingSnapshots')}</span>
                            </div>
                        ) : (
                            visibleSnapshots.map((snap) => {
                                const isBaseline = currentBaselineId === snap.id;
                                return (
                                    <div
                                        key={snap.id}
                                        className={clsx(
                                            'flex items-center justify-between gap-3 p-3 rounded-lg border transition-all',
                                            isBaseline
                                                ? 'bg-accent-primary/10 border-accent-primary'
                                                : 'bg-base/60 border-default hover:border-strong',
                                        )}
                                    >
                                        <div className="flex flex-col min-w-0 flex-1">
                                            <div className="flex items-center gap-2">
                                                <span className="font-semibold text-primary truncate">
                                                    {snap.name}
                                                </span>
                                                {isBaseline && (
                                                    <span className="px-1.5 py-0.5 rounded text-[10px] bg-accent-primary text-inverse font-medium">
                                                        {t(
                                                            'editor.visualExplain.activeBaseline',
                                                            'Active Baseline',
                                                        )}
                                                    </span>
                                                )}
                                                {snap.isPinned && (
                                                    <Pin
                                                        size={12}
                                                        className="text-accent shrink-0"
                                                    />
                                                )}
                                            </div>

                                            <div className="flex flex-wrap items-center gap-3 text-muted text-[11px] mt-1">
                                                <span className="flex items-center gap-1">
                                                    <Calendar size={11} />
                                                    {new Date(snap.createdAt).toLocaleDateString()}
                                                </span>
                                                {snap.context?.engine && (
                                                    <span className="flex items-center gap-1 font-mono uppercase">
                                                        <Database size={11} />
                                                        {snap.context.engine}
                                                    </span>
                                                )}
                                                {snap.context?.connectionName && (
                                                    <span
                                                        className="truncate max-w-[120px]"
                                                        title={snap.context.connectionName}
                                                    >
                                                        {snap.context.connectionName}
                                                    </span>
                                                )}
                                                {(snap.context?.databaseName ||
                                                    snap.context?.schema) && (
                                                    <span className="font-mono text-[10px] text-muted">
                                                        {[
                                                            snap.context.databaseName,
                                                            snap.context.schema,
                                                        ]
                                                            .filter(Boolean)
                                                            .join('.')}
                                                    </span>
                                                )}
                                                {snap.totalCost != null && (
                                                    <span>
                                                        {t('editor.visualExplain.cost')}:{' '}
                                                        {formatCost(snap.totalCost)}
                                                    </span>
                                                )}
                                                {snap.executionTimeMs != null && (
                                                    <span>
                                                        {t('editor.visualExplain.time')}:{' '}
                                                        <bdi>
                                                            {formatTime(snap.executionTimeMs)}
                                                        </bdi>
                                                    </span>
                                                )}
                                            </div>
                                        </div>

                                        <div className="flex items-center gap-1.5 shrink-0">
                                            <button
                                                type="button"
                                                onClick={() => onSelectBaseline(snap)}
                                                className={clsx(
                                                    'flex items-center gap-1 px-2.5 py-1 rounded border transition-colors text-xs font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus',
                                                    isBaseline
                                                        ? 'bg-accent-primary text-inverse border-accent-primary'
                                                        : 'bg-surface hover:bg-surface-secondary text-primary border-default',
                                                )}
                                            >
                                                <Split size={12} />
                                                <span>
                                                    {isBaseline
                                                        ? t(
                                                              'editor.visualExplain.isBaseline',
                                                              'Selected',
                                                          )
                                                        : t(
                                                              'editor.visualExplain.setAsBaseline',
                                                              'Compare',
                                                          )}
                                                </span>
                                            </button>

                                            <button
                                                type="button"
                                                onClick={() => onTogglePinSnapshot(snap.id)}
                                                className="p-1 rounded text-secondary hover:text-primary hover:bg-surface-secondary transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                                                aria-label={
                                                    snap.isPinned
                                                        ? t(
                                                              'editor.visualExplain.unpinSnapshot',
                                                              'Unpin',
                                                          )
                                                        : t(
                                                              'editor.visualExplain.pinSnapshot',
                                                              'Pin',
                                                          )
                                                }
                                                title={
                                                    snap.isPinned
                                                        ? t(
                                                              'editor.visualExplain.unpinSnapshot',
                                                              'Unpin',
                                                          )
                                                        : t(
                                                              'editor.visualExplain.pinSnapshot',
                                                              'Pin',
                                                          )
                                                }
                                            >
                                                {snap.isPinned ? (
                                                    <PinOff size={14} />
                                                ) : (
                                                    <Pin size={14} />
                                                )}
                                            </button>

                                            <button
                                                type="button"
                                                onClick={() => onDeleteSnapshot(snap.id)}
                                                className="p-1 rounded text-secondary hover:text-accent-error hover:bg-surface-secondary transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                                                aria-label={t('common.delete', 'Delete')}
                                                title={t('common.delete', 'Delete')}
                                            >
                                                <Trash2 size={14} />
                                            </button>
                                        </div>
                                    </div>
                                );
                            })
                        )}
                    </div>
                </div>
            </Modal>
        );
    },
);
