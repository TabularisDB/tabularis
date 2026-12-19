import {useEffect, useRef, type RefObject} from 'react';
import {useNotebookPanelEscape} from '@/hooks/useNotebookPanelEscape';
import {useTranslation} from 'react-i18next';
import {History, X, Check} from 'lucide-react';
import type {NotebookState} from '@/types/notebook';
import {describeChange, type ChangeDescriptor} from '@/utils/notebookUndo';

interface NotebookHistoryPanelProps {
    /** Full timeline, oldest first. */
    states: NotebookState[];
    currentIndex: number;
    onJump: (index: number) => void;
    trigger: RefObject<HTMLButtonElement | null>;
    onClose: (reason?: 'outside') => void;
}

export function NotebookHistoryPanel({
    states,
    currentIndex,
    onJump,
    trigger,
    onClose,
}: NotebookHistoryPanelProps) {
    const {t} = useTranslation();
    const panelRef = useRef<HTMLDivElement>(null);

    useNotebookPanelEscape(true, onClose);
    useEffect(() => {
        const handleClickOutside = (e: MouseEvent) => {
            const target = e.target as Node;
            if (!panelRef.current?.contains(target) && !trigger.current?.contains(target))
                onClose('outside');
        };
        document.addEventListener('mousedown', handleClickOutside);
        return () => document.removeEventListener('mousedown', handleClickOutside);
    }, [onClose, trigger]);

    const labelFor = (d: ChangeDescriptor): string =>
        t(`editor.notebook.history.change.${d.kind}`, {n: d.n ?? 0});

    const descriptorAt = (index: number): ChangeDescriptor =>
        index === 0 ? {kind: 'initial'} : describeChange(states[index - 1], states[index]);

    return (
        <div
            ref={panelRef}
            role="region"
            aria-label={t('editor.notebook.history.title')}
            className="notebook-history absolute right-2 top-12 z-40 w-72 max-w-full flex flex-col bg-elevated border border-strong rounded-lg shadow-2xl overflow-hidden"
        >
            <div className="flex items-center justify-between px-3 py-2 border-b border-default bg-base">
                <div className="flex items-center gap-2 text-sm font-semibold text-primary">
                    <History size={14} className="text-secondary" />
                    {t('editor.notebook.history.title')}
                </div>
                <button
                    type="button"
                    autoFocus
                    onClick={() => onClose()}
                    aria-label={t('common.close')}
                    className="text-secondary hover:text-primary transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                >
                    <X size={16} />
                </button>
            </div>

            <div className="overflow-y-auto py-1">
                {/* Newest first */}
                {states
                    .map((_, index) => index)
                    .reverse()
                    .map((index) => {
                        const isCurrent = index === currentIndex;
                        const descriptor = descriptorAt(index);
                        return (
                            <button
                                key={index}
                                aria-current={isCurrent}
                                onClick={() => {
                                    if (!isCurrent) onJump(index);
                                }}
                                className={`w-full text-left px-3 py-1.5 flex items-center gap-2 transition-colors ${
                                    isCurrent
                                        ? 'bg-accent-primary/10 text-primary cursor-default'
                                        : 'text-secondary hover:bg-surface-secondary hover:text-primary'
                                }`}
                            >
                                <span className="w-4 shrink-0 text-center">
                                    {isCurrent ? (
                                        <Check size={12} className="text-accent" />
                                    ) : (
                                        <span className="text-[10px] text-muted">{index + 1}</span>
                                    )}
                                </span>
                                <span className="min-w-0 flex-1">
                                    <span className="block truncate text-[12px]">
                                        {labelFor(descriptor)}
                                    </span>
                                    {descriptor.detail && (
                                        <span className="block truncate text-[10px] text-muted font-mono">
                                            {descriptor.detail}
                                        </span>
                                    )}
                                </span>
                            </button>
                        );
                    })}
            </div>
        </div>
    );
}
