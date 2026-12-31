import {useCallback, useRef, useState} from 'react';
import {useTranslation} from 'react-i18next';
import {Database, FileText, Plus} from 'lucide-react';
import {ContextMenu} from '@/components/ui/ContextMenu';
import {useNotebookPanelEscape} from '@/hooks/useNotebookPanelEscape';

interface AddCellButtonProps {
    onAddSql: () => void;
    onAddMarkdown: () => void;
    compact?: boolean;
}

export function AddCellButton({onAddSql, onAddMarkdown, compact}: AddCellButtonProps) {
    const {t} = useTranslation();
    const [isOpen, setIsOpen] = useState(false);
    const [openUpward, setOpenUpward] = useState(false);
    const buttonRef = useRef<HTMLButtonElement>(null);
    const closeMenu = useCallback(() => setIsOpen(false), []);
    useNotebookPanelEscape(isOpen, () => {
        closeMenu();
        buttonRef.current?.focus();
    });

    const handleToggle = () => {
        if (!isOpen && buttonRef.current) {
            const rect = buttonRef.current.getBoundingClientRect();
            const spaceBelow = window.innerHeight - rect.bottom;
            setOpenUpward(spaceBelow < 90);
        }
        setIsOpen((prev) => !prev);
    };

    return (
        <div className="notebook-add relative flex items-center justify-center h-8 group">
            {/* Divider line */}
            <div className="absolute inset-x-4 top-1/2 h-px bg-default opacity-0 group-hover:opacity-100 transition-opacity" />

            {/* Add button */}
            <button
                ref={buttonRef}
                type="button"
                onClick={handleToggle}
                aria-label={t('editor.notebook.addCell')}
                aria-expanded={isOpen}
                className="notebook-reveal relative z-10 flex items-center justify-center w-6 h-6 rounded-full bg-surface-secondary text-muted hover:text-primary hover:bg-surface-tertiary opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-all focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
            >
                <Plus size={14} />
            </button>

            {/* Dropdown */}
            {isOpen && compact && (
                <ContextMenu
                    compact
                    x={0}
                    y={0}
                    items={[
                        {label: t('editor.notebook.addSqlCell'), icon: Database, action: onAddSql},
                        {
                            label: t('editor.notebook.addMarkdownCell'),
                            icon: FileText,
                            action: onAddMarkdown,
                        },
                    ]}
                    onClose={closeMenu}
                    listenForDocumentEscape={false}
                    onEscape={() => buttonRef.current?.focus()}
                />
            )}
            {isOpen && !compact && (
                <>
                    <div role="presentation" className="fixed inset-0 z-10" onClick={closeMenu} />
                    <div
                        className={`absolute z-20 bg-elevated border border-default rounded-lg shadow-lg overflow-hidden ${
                            openUpward ? 'bottom-full mb-1' : 'top-full mt-1'
                        }`}
                    >
                        <button
                            type="button"
                            onClick={() => {
                                onAddSql();
                                setIsOpen(false);
                            }}
                            className="flex items-center gap-2 px-3 py-1.5 text-xs text-secondary hover:bg-surface-secondary w-full text-start"
                        >
                            <span className="text-[10px] font-semibold px-1 py-0.5 rounded bg-accent-success/15 text-accent-success">
                                SQL
                            </span>
                            {t('editor.notebook.addSqlCell')}
                        </button>
                        <button
                            type="button"
                            onClick={() => {
                                onAddMarkdown();
                                setIsOpen(false);
                            }}
                            className="flex items-center gap-2 px-3 py-1.5 text-xs text-secondary hover:bg-surface-secondary w-full text-start"
                        >
                            <span className="text-[10px] font-semibold px-1 py-0.5 rounded bg-accent-primary/15 text-accent">
                                MD
                            </span>
                            {t('editor.notebook.addMarkdownCell')}
                        </button>
                    </div>
                </>
            )}
        </div>
    );
}
