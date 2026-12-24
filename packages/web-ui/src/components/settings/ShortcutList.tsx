import type {ReactNode, Ref} from 'react';
import {useTranslation} from 'react-i18next';
import {Keyboard, Lock, Search} from 'lucide-react';
import {formatShortcut, type ResolvedShortcut, type UserOverrides} from '@/utils/keybindings';
import {filterShortcuts, SHORTCUT_CATEGORIES} from '@/utils/shortcutSearch';

interface ShortcutSearchFieldProps {
    value: string;
    onChange: (value: string) => void;
    inputRef?: Ref<HTMLInputElement>;
}

/** Search field that filters a shortcut list by action name or key combination. */
export function ShortcutSearchField({value, onChange, inputRef}: ShortcutSearchFieldProps) {
    const {t} = useTranslation();
    return (
        <div className="relative">
            <Search
                size={12}
                className="pointer-events-none absolute start-2.5 top-1/2 -translate-y-1/2 text-muted"
            />
            <input
                ref={inputRef}
                type="search"
                autoCorrect="off"
                autoCapitalize="off"
                autoComplete="off"
                spellCheck={false}
                aria-label={t('settings.shortcuts.searchPlaceholder')}
                placeholder={t('settings.shortcuts.searchPlaceholder')}
                value={value}
                onChange={(e) => onChange(e.target.value)}
                className="w-full rounded-lg border border-default bg-base py-1.5 ps-7 pe-3 text-xs text-primary placeholder:text-muted focus:border-focus focus:outline-none focus-visible:ring-1 focus-visible:ring-focus"
            />
        </div>
    );
}

interface ShortcutListProps {
    shortcuts: readonly ResolvedShortcut[];
    overrides: UserOverrides;
    isMac: boolean;
    query: string;
    emptyMessage?: string;
    /** Extra controls shown before the key combination of a row (edit, reset). */
    renderActions?: (shortcut: ResolvedShortcut, hasOverride: boolean) => ReactNode;
}

/**
 * Shortcuts grouped by category, filtered by `query`, with the effective key
 * combination for the current platform (user overrides applied).
 */
export function ShortcutList({
    shortcuts,
    overrides,
    isMac,
    query,
    emptyMessage,
    renderActions,
}: ShortcutListProps) {
    const {t} = useTranslation();
    const label = (s: ResolvedShortcut) => t(s.i18nKey as Parameters<typeof t>[0]);
    const visibleShortcuts = filterShortcuts(shortcuts, query, label, overrides, isMac);

    return (
        <>
            {visibleShortcuts.length === 0 && (
                <p role="status" className="px-1 py-6 text-center text-sm text-muted">
                    {emptyMessage ?? t('settings.shortcuts.noMatches')}
                </p>
            )}
            {SHORTCUT_CATEGORIES.map((cat) => {
                const items = visibleShortcuts.filter((s) => s.category === cat);
                if (!items.length) return null;
                return (
                    <div
                        key={cat}
                        className="bg-elevated border border-default rounded-xl overflow-hidden"
                    >
                        <div className="px-5 py-3 border-b border-default bg-surface-secondary/20">
                            <h3 className="text-xs font-semibold text-muted uppercase tracking-widest">
                                {t(
                                    `settings.shortcuts.categories.${cat}` as Parameters<
                                        typeof t
                                    >[0],
                                )}
                            </h3>
                        </div>
                        <div className="divide-y divide-default">
                            {items.map((s) => {
                                const hasOverride = !!overrides[s.id];
                                return (
                                    <div
                                        key={s.id}
                                        data-setting={s.id}
                                        className="flex items-center px-5 py-3.5 gap-4 hover:bg-surface-secondary/20 transition-colors"
                                    >
                                        <div className="shrink-0">
                                            {s.overridable ? (
                                                <Keyboard size={14} className="text-accent" />
                                            ) : (
                                                <span
                                                    title={t('settings.shortcuts.notOverridable')}
                                                >
                                                    <Lock size={14} className="text-muted/50" />
                                                </span>
                                            )}
                                        </div>

                                        <div className="flex-1 min-w-0">
                                            <span className="text-sm text-primary">{label(s)}</span>
                                            {hasOverride && (
                                                <span className="ms-2 text-xs text-accent font-medium">
                                                    {t('settings.shortcuts.customized')}
                                                </span>
                                            )}
                                        </div>

                                        <div className="flex items-center gap-2 shrink-0">
                                            {renderActions?.(s, hasOverride)}

                                            <kbd className="px-2.5 py-1 text-xs font-mono bg-surface-secondary border border-default rounded-lg text-secondary min-w-[100px] text-center">
                                                {formatShortcut(s, overrides, isMac)}
                                            </kbd>
                                        </div>
                                    </div>
                                );
                            })}
                        </div>
                    </div>
                );
            })}
        </>
    );
}
