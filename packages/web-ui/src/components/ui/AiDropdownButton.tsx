import {useCallback, useRef, useState} from 'react';
import {useTranslation} from 'react-i18next';
import {Sparkles, BookOpen, ChevronUp, WandSparkles} from 'lucide-react';
import {useEscapeKey} from '@/hooks/useEscapeKey';

interface AiDropdownButtonProps {
    onGenerate: () => void;
    onExplain: () => void;
    onEditSelection?: () => void;
    hasSelection?: boolean;
    disableAll?: boolean;
    disableExplain?: boolean;
    compact?: boolean;
}

export function AiDropdownButton({
    onGenerate,
    onExplain,
    onEditSelection,
    hasSelection,
    disableAll,
    disableExplain,
    compact,
}: AiDropdownButtonProps) {
    const {t} = useTranslation();
    const [isOpen, setIsOpen] = useState(false);
    const trigger = useRef<HTMLButtonElement>(null);
    const close = useCallback(() => setIsOpen(false), []);
    useEscapeKey(isOpen, () => {
        close();
        trigger.current?.focus();
    });

    const iconSize = compact ? 10 : 12;
    const btnClass = compact
        ? 'flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] text-muted hover:text-accent-secondary bg-elevated/80 hover:bg-accent-secondary/20 border border-default hover:border-accent-secondary/40 transition-all disabled:opacity-30 disabled:pointer-events-none backdrop-blur-sm'
        : 'flex items-center gap-1.5 px-2 py-1 rounded text-xs text-muted hover:text-accent-secondary bg-elevated/80 hover:bg-accent-secondary/20 border border-default hover:border-accent-secondary/40 transition-all disabled:opacity-30 disabled:pointer-events-none backdrop-blur-sm';

    return (
        <div className="relative">
            <button
                ref={trigger}
                type="button"
                onClick={() => setIsOpen(!isOpen)}
                disabled={disableAll}
                aria-expanded={isOpen}
                className={btnClass}
                title="AI"
            >
                <Sparkles size={iconSize} />
                AI
                <ChevronUp
                    size={iconSize - 2}
                    className={`transition-transform ${isOpen ? 'rotate-180' : ''}`}
                />
            </button>

            {isOpen && (
                <>
                    <div role="presentation" className="fixed inset-0 z-10" onClick={close} />
                    <div className="absolute bottom-full mb-1 right-0 z-20 bg-elevated border border-default rounded-lg shadow-lg overflow-hidden min-w-[160px] [&>button:focus-visible]:outline [&>button:focus-visible]:outline-2 [&>button:focus-visible]:-outline-offset-2 [&>button:focus-visible]:outline-focus pointer-coarse:[&>button]:min-h-touch">
                        <button
                            type="button"
                            onClick={() => {
                                onGenerate();
                                setIsOpen(false);
                            }}
                            className="flex items-center gap-2 px-3 py-1.5 text-xs text-secondary hover:bg-accent-secondary/15 hover:text-accent-secondary w-full text-left transition-colors"
                        >
                            <Sparkles size={12} className="text-accent-secondary" />
                            {t('ai.generateSql')}
                        </button>
                        {onEditSelection && (
                            <button
                                type="button"
                                disabled={!hasSelection}
                                title={hasSelection ? undefined : t('ai.selectSql')}
                                onClick={() => {
                                    close();
                                    onEditSelection();
                                }}
                                className="flex items-center gap-2 px-3 py-1.5 text-xs text-secondary enabled:hover:bg-accent-primary/10 enabled:hover:text-primary w-full text-left disabled:opacity-50"
                            >
                                <WandSparkles size={12} className="shrink-0 text-accent" />
                                {t('ai.editSelection')}
                            </button>
                        )}
                        <button
                            type="button"
                            onClick={() => {
                                onExplain();
                                setIsOpen(false);
                            }}
                            disabled={disableExplain}
                            className="flex items-center gap-2 px-3 py-1.5 text-xs text-secondary hover:bg-accent-primary/15 hover:text-accent w-full text-left transition-colors disabled:opacity-30 disabled:pointer-events-none"
                        >
                            <BookOpen size={12} className="text-accent" />
                            {t('ai.explain')}
                        </button>
                    </div>
                </>
            )}
        </div>
    );
}
