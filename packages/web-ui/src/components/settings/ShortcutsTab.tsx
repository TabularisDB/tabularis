import {useState, useCallback} from 'react';
import {useTranslation} from 'react-i18next';
import {Keyboard, RotateCcw} from 'lucide-react';
import {useKeybindings} from '@/hooks/useKeybindings';
import {useAlert} from '@/hooks/useAlert';
import {formatShortcut, keyMatchesOverlap, matchesReservedShortcut} from '@/utils/keybindings';
import type {KeyMatch} from '@/utils/keybindings';
import {ShortcutsEditModal} from '@/components/modals/ShortcutsEditModal';
import {SettingSection} from './SettingControls';
import {ShortcutList, ShortcutSearchField} from './ShortcutList';

interface EditingShortcut {
    id: string;
    label: string;
    current: string;
}

/* ── Main tab ── */

export function ShortcutsTab() {
    const {t} = useTranslation();
    const {showAlert} = useAlert();
    const {shortcuts, saveOverride, resetOverride, overrides, isMac} = useKeybindings();
    const [editingShortcut, setEditingShortcut] = useState<EditingShortcut | null>(null);
    const [searchQuery, setSearchQuery] = useState('');

    const openEdit = useCallback(
        (s: (typeof shortcuts)[number]) => {
            setEditingShortcut({
                id: s.id,
                label: t(s.i18nKey as Parameters<typeof t>[0]),
                current: formatShortcut(s, overrides, isMac),
            });
        },
        [t, overrides, isMac],
    );

    const handleSave = useCallback(
        async (match: KeyMatch) => {
            if (!editingShortcut) return;
            const editedShortcut = shortcuts.find((shortcut) => shortcut.id === editingShortcut.id);
            if (!editedShortcut) return;
            const defaultMatch = isMac ? editedShortcut.macMatch : editedShortcut.winMatch;
            const usesOwnDefault = keyMatchesOverlap(match, defaultMatch, isMac);
            const conflict = shortcuts.find((shortcut) => {
                if (shortcut.id === editingShortcut.id) return false;
                const conflictsWithCurrent =
                    keyMatchesOverlap(match, shortcut.match, isMac) ||
                    matchesReservedShortcut(shortcut.id, match, isMac);
                if (!conflictsWithCurrent || !usesOwnDefault) {
                    return conflictsWithCurrent;
                }

                const shortcutDefault = isMac ? shortcut.macMatch : shortcut.winMatch;
                const existsInDefaultLayout =
                    keyMatchesOverlap(defaultMatch, shortcutDefault, isMac) ||
                    matchesReservedShortcut(shortcut.id, defaultMatch, isMac);
                return !existsInDefaultLayout;
            });
            if (conflict) {
                showAlert(
                    t('settings.shortcuts.conflict', {
                        shortcut: t(conflict.i18nKey as Parameters<typeof t>[0]),
                    }),
                    {title: t('common.error'), kind: 'error'},
                );
                return;
            }

            try {
                if (isMac) {
                    await saveOverride(
                        editingShortcut.id,
                        match,
                        overrides[editingShortcut.id]?.win ?? editedShortcut.winMatch,
                    );
                } else {
                    await saveOverride(
                        editingShortcut.id,
                        overrides[editingShortcut.id]?.mac ?? editedShortcut.macMatch,
                        match,
                    );
                }
                setEditingShortcut(null);
            } catch (error) {
                showAlert(String(error), {
                    title: t('common.error'),
                    kind: 'error',
                });
            }
        },
        [editingShortcut, isMac, saveOverride, overrides, shortcuts, showAlert, t],
    );

    const handleReset = useCallback(
        async (id: string) => {
            try {
                await resetOverride(id);
            } catch (error) {
                showAlert(String(error), {
                    title: t('common.error'),
                    kind: 'error',
                });
            }
        },
        [resetOverride, showAlert, t],
    );

    return (
        <>
            <ShortcutsEditModal
                key={editingShortcut?.id ?? 'closed'}
                isOpen={editingShortcut !== null}
                label={editingShortcut?.label ?? ''}
                current={editingShortcut?.current ?? ''}
                onClose={() => setEditingShortcut(null)}
                onSave={handleSave}
                isMac={isMac}
            />

            <SettingSection
                title={t('settings.shortcuts.title')}
                icon={<Keyboard size={14} className="text-muted" />}
                description={
                    isMac
                        ? 'Use \u2318 (Cmd) as the main modifier. Shortcuts with a lock icon are built-in and cannot be changed.'
                        : 'Use Ctrl as the main modifier. Shortcuts with a lock icon are built-in and cannot be changed.'
                }
            >
                <div className="space-y-4 pt-3">
                    <ShortcutSearchField value={searchQuery} onChange={setSearchQuery} />
                    <ShortcutList
                        shortcuts={shortcuts}
                        overrides={overrides}
                        isMac={isMac}
                        query={searchQuery}
                        renderActions={(s, hasOverride) =>
                            s.overridable ? (
                                <>
                                    <button
                                        onClick={() => openEdit(s)}
                                        className="px-2.5 py-1 text-xs rounded-lg border border-default text-muted hover:text-primary hover:border-accent-primary/60 hover:bg-accent-primary/5 transition-colors"
                                    >
                                        {t('common.edit')}
                                    </button>
                                    {hasOverride && (
                                        <button
                                            onClick={() => void handleReset(s.id)}
                                            title={t('settings.shortcuts.resetToDefault')}
                                            className="p-1.5 rounded-lg text-muted hover:text-primary hover:bg-surface-secondary transition-colors"
                                        >
                                            <RotateCcw size={13} />
                                        </button>
                                    )}
                                </>
                            ) : null
                        }
                    />
                </div>
            </SettingSection>
        </>
    );
}
