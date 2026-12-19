import {useState, useEffect, useCallback, useId, useMemo} from 'react';
import {useTranslation} from 'react-i18next';
import {
    X,
    Loader2,
    Database,
    ArrowLeft,
    AlertTriangle,
    CheckCircle2,
    Copy,
    KeyRound,
    Lock,
    FolderPlus,
    FlaskConical,
    ListChecks,
    Search,
    ChevronDown,
    ChevronRight,
    ExternalLink,
} from 'lucide-react';
import clsx from 'clsx';
import {toErrorMessage} from '@/utils/errors';
import {useDatabase} from '@/hooks/useDatabase';
import type {ConnectionGroup} from '@/contexts/DatabaseContext';
import {flattenGroupTree} from '@/utils/groupTree';
import {Select} from '@/components/ui/Select';
import {Modal} from '@/components/ui/Modal';
import {PasswordInput} from '@/components/ui/PasswordInput';
import {BetaBadge} from '@/components/ui/BetaBadge';
import {GITHUB_ISSUES_URL, WEBSITE_URL} from '@/config/links';
import type {ConnectionImportFile} from '@/api/contract';
import type {SourcePickerEntry} from '@/utils/importSources';
import type {
    ImportSourceInfo,
    ImportPreview,
    ImportItem,
    ImportResolution,
    ImportAction,
} from '@/types/connectionImport';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import {usePlatformCapabilities} from '@/hooks/usePlatformCapabilities';
import {prepareConnectionImportFile} from '@/utils/connectionFiles';
import {
    buildSourcePickerEntries,
    isSelectableSource,
    PROJECT_CONFIG_SOURCE_ID,
    TABULARIS_SOURCE_ID,
    visibleSourceIds,
} from '@/utils/importSources';

interface ImportFromAppModalProps {
    isOpen: boolean;
    onClose: () => void;
    /** Called after a successful import so the caller can reload connections. */
    onImported: () => void;
}

type Step = 'picker' | 'preview' | 'password';

/** Sentinel `groupChoice` values that aren't a real group id. */
const GROUP_NONE = '__none__';
const GROUP_NEW = '__new__';
/** Bulk-only sentinel: leave each connection's own group choice untouched. */
const GROUP_KEEP = '__keep__';
/** Bulk-only sentinel: leave each connection's own action untouched. */
const ACTION_KEEP = '__keep__';
/** Wiki section that lists every app Tabularis can import connections from. */
const SUPPORTED_SOURCES_URL = `${WEBSITE_URL}/wiki/connections#import-from-other-sql-clients-beta`;

export const ImportFromAppModal = ({isOpen, onClose, onImported}: ImportFromAppModalProps) => {
    const {t} = useTranslation();
    const client = useTabularisClient();
    const platform = usePlatformCapabilities();
    const {connectionGroups} = useDatabase();

    const [step, setStep] = useState<Step>('picker');
    const [sources, setSources] = useState<ImportSourceInfo[]>([]);
    const [selectedId, setSelectedId] = useState<string | null>(null);
    const [includePasswords, setIncludePasswords] = useState(true);
    const [preview, setPreview] = useState<ImportPreview | null>(null);
    const [resolutions, setResolutions] = useState<Record<number, ImportAction>>({});
    // Per-item group selection for new imports: a group id, GROUP_NONE, or GROUP_NEW.
    const [groupChoice, setGroupChoice] = useState<Record<number, string>>({});
    const [newGroupName, setNewGroupName] = useState<Record<number, string>>({});
    // Parent group id for a "new group" choice; GROUP_NONE means top level.
    const [newGroupParent, setNewGroupParent] = useState<Record<number, string>>({});
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    // Encrypted Tabularis export: the opaque backend file reference awaiting a password.
    const [pendingFile, setPendingFile] = useState<ConnectionImportFile | null>(null);
    const [password, setPassword] = useState('');
    // Bulk actions shown above the preview list.
    const [bulkAction, setBulkAction] = useState<string>(ACTION_KEEP);
    const [bulkGroup, setBulkGroup] = useState<string>(GROUP_KEEP);
    const [bulkNewName, setBulkNewName] = useState('');
    const [bulkNewParent, setBulkNewParent] = useState<string>(GROUP_NONE);
    // Source picker: the search text, and the groups the user collapsed (groups start expanded).
    const [query, setQuery] = useState('');
    const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});

    const reset = useCallback(() => {
        setStep('picker');
        setSelectedId(null);
        setIncludePasswords(true);
        setPreview(null);
        setResolutions({});
        setGroupChoice({});
        setNewGroupName({});
        setError(null);
        setLoading(false);
        setPendingFile(null);
        setPassword('');
        setBulkAction(ACTION_KEEP);
        setBulkGroup(GROUP_KEEP);
        setBulkNewName('');
        setBulkNewParent(GROUP_NONE);
        setQuery('');
        setCollapsedGroups({});
    }, []);

    // Load the source list whenever the modal opens.
    useEffect(() => {
        if (!isOpen) return;
        reset();
        setLoading(true);
        const tabularisSource: ImportSourceInfo = {
            id: TABULARIS_SOURCE_ID,
            displayName: 'Tabularis',
            available: true,
            connectionCount: 0,
            readsPasswordsFromKeychain: false,
            needsFile: true,
            manualPathSupported: false,
        };
        client
            .call('list_connection_import_sources', undefined)
            .then((list) => {
                const all = [tabularisSource, ...list];
                setSources(all);
                const firstAvailable = all.find(isSelectableSource);
                setSelectedId(firstAvailable?.id ?? null);
            })
            .catch((e) => setError(toErrorMessage(e)))
            .finally(() => setLoading(false));
    }, [client, isOpen, reset]);

    const entries = useMemo(
        () =>
            buildSourcePickerEntries(sources, query, {
                jetbrains: t('connections.importFromApp.groups.jetbrains'),
            }),
        [sources, query, t],
    );
    const selectedSource = sources.find((s) => s.id === selectedId) ?? null;
    const changeQuery = (value: string) => {
        setQuery(value);
        // A search shows its matches, so it opens every collapsed group.
        setCollapsedGroups({});
    };
    // Continue acts on the selected source only while the picker shows it.
    const canContinueFromPicker =
        !!selectedSource &&
        isSelectableSource(selectedSource) &&
        visibleSourceIds(entries, collapsedGroups).has(selectedSource.id);

    // Seed the preview step from a returned ImportPreview: import everything,
    // skip duplicates, and default each item's group to its source folder
    // (reusing a matching existing group, otherwise pre-filling a new-group name).
    const showPreview = (result: ImportPreview) => {
        const defaults: Record<number, ImportAction> = {};
        const groupDefaults: Record<number, string> = {};
        const newNameDefaults: Record<number, string> = {};
        for (const item of result.items) {
            defaults[item.index] = item.status.kind === 'duplicate' ? 'skip' : 'import';
            if (item.groupName) {
                const match = connectionGroups.find(
                    (g) => g.name.trim().toLowerCase() === item.groupName!.trim().toLowerCase(),
                );
                if (match) {
                    groupDefaults[item.index] = match.id;
                } else {
                    groupDefaults[item.index] = GROUP_NEW;
                    newNameDefaults[item.index] = item.groupName;
                }
            } else {
                groupDefaults[item.index] = GROUP_NONE;
            }
        }
        setPreview(result);
        setResolutions(defaults);
        setGroupChoice(groupDefaults);
        setNewGroupName(newNameDefaults);
        setBulkAction(ACTION_KEEP);
        setBulkGroup(GROUP_KEEP);
        setBulkNewName('');
        setBulkNewParent(GROUP_NONE);
        setStep('preview');
    };

    const handleContinue = async () => {
        if (!selectedSource || !canContinueFromPicker) {
            return;
        }
        setError(null);
        setLoading(true);
        try {
            // Tabularis export file: parse (decrypt if needed), then preview.
            if (selectedSource.id === TABULARIS_SOURCE_ID) {
                const picked = await platform.chooseInputFile({
                    filters: [{name: 'JSON', extensions: ['json']}],
                });
                if (!picked) return;
                const file = await prepareConnectionImportFile(client, platform, picked);
                const result = await client.call('preview_tabularis_import_file', {
                    file,
                });
                if (result.kind === 'passwordRequired') {
                    setPendingFile(file);
                    setPassword('');
                    setError(null);
                    setStep('password');
                    return;
                }
                showPreview(result.preview);
                return;
            }

            let file: ConnectionImportFile | null = null;
            const canChooseServerPath =
                typeof platform.supports === 'function'
                    ? platform.supports('chooseServerPath')
                    : false;
            const needsManualPath = selectedSource.manualPathSupported && !selectedSource.available;
            if (needsManualPath && canChooseServerPath) {
                const picked = await platform.chooseServerPath({kind: 'directory'});
                if (!picked) return;
                file = {kind: 'serverPath', path: picked.reference};
            } else if (selectedSource.needsFile || (needsManualPath && !canChooseServerPath)) {
                const picked = await platform.chooseInputFile({
                    filters:
                        selectedSource.id === PROJECT_CONFIG_SOURCE_ID
                            ? [
                                  {
                                      name: 'Configuration Files',
                                      extensions: ['env', 'yaml', 'yml'],
                                  },
                              ]
                            : undefined,
                });
                if (!picked) return;
                file = await prepareConnectionImportFile(client, platform, picked);
            }
            const result = await client.call('preview_connection_import', {
                sourceId: selectedSource.id,
                includePasswords,
                file,
            });
            showPreview(result);
        } catch (e) {
            setError(toErrorMessage(e));
        } finally {
            setLoading(false);
        }
    };

    const handleDecryptImport = async () => {
        if (!pendingFile || !password) return;
        setError(null);
        setLoading(true);
        try {
            const result = await client.call('preview_tabularis_import_file', {
                file: pendingFile,
                password,
            });
            if (result.kind === 'passwordRequired') {
                throw new Error('This connection export requires a password');
            }
            showPreview(result.preview);
        } catch (e) {
            setError(toErrorMessage(e));
        } finally {
            setLoading(false);
        }
    };

    const handleApply = async () => {
        if (!preview || !selectedSource) return;
        setError(null);
        setLoading(true);
        try {
            const payload: ImportResolution[] = preview.items.map((item) => {
                const action = resolutions[item.index] ?? 'skip';
                if (action === 'replace' && item.status.kind === 'duplicate') {
                    return {index: item.index, action, replaceExistingId: item.status.existingId};
                }
                if (action === 'import') {
                    const choice = groupChoice[item.index] ?? GROUP_NONE;
                    if (choice === GROUP_NEW) {
                        const name = newGroupName[item.index]?.trim();
                        // An empty new-group name means "no group".
                        if (!name) {
                            return {index: item.index, action, groupId: ''};
                        }
                        const parent = newGroupParent[item.index];
                        return {
                            index: item.index,
                            action,
                            newGroupName: name,
                            ...(parent && parent !== GROUP_NONE ? {newGroupParentId: parent} : {}),
                        };
                    }
                    // GROUP_NONE clears the group; any other value is an existing group id.
                    return {
                        index: item.index,
                        action,
                        groupId: choice === GROUP_NONE ? '' : choice,
                    };
                }
                return {index: item.index, action};
            });
            if (selectedSource.id === TABULARIS_SOURCE_ID) {
                await client.call('apply_prepared_tabularis_import', {
                    resolutions: payload,
                });
            } else {
                await client.call('apply_connection_import', {
                    sourceId: selectedSource.id,
                    resolutions: payload,
                });
            }
            onImported();
            onClose();
        } catch (e) {
            setError(toErrorMessage(e));
        } finally {
            setLoading(false);
        }
    };

    // Bulk "action for all": import or skip every listed connection at once.
    // ACTION_KEEP leaves each item's own choice intact.
    const applyBulkAction = (action: string) => {
        setBulkAction(action);
        if (action === ACTION_KEEP || !preview) return;
        const next: Record<number, ImportAction> = {};
        preview.items.forEach((i) => {
            next[i.index] = action as ImportAction;
        });
        setResolutions(next);
    };

    // Bulk "destination group for all": writes the chosen group to every item's
    // per-connection resolution. GROUP_KEEP leaves each item's own choice intact.
    const applyBulkGroup = (choice: string) => {
        setBulkGroup(choice);
        if (choice === GROUP_KEEP || !preview) return;
        const next: Record<number, string> = {};
        preview.items.forEach((i) => {
            next[i.index] = choice;
        });
        setGroupChoice(next);
        if (choice === GROUP_NEW) {
            const names: Record<number, string> = {};
            const parents: Record<number, string> = {};
            preview.items.forEach((i) => {
                names[i.index] = bulkNewName;
                parents[i.index] = bulkNewParent;
            });
            setNewGroupName(names);
            setNewGroupParent(parents);
        }
    };

    const applyBulkNewName = (name: string) => {
        setBulkNewName(name);
        if (!preview) return;
        const next: Record<number, string> = {};
        preview.items.forEach((i) => {
            next[i.index] = name;
        });
        setNewGroupName(next);
    };

    const applyBulkNewParent = (parent: string) => {
        setBulkNewParent(parent);
        if (!preview) return;
        const next: Record<number, string> = {};
        preview.items.forEach((i) => {
            next[i.index] = parent;
        });
        setNewGroupParent(next);
    };

    if (!isOpen) return null;

    const importCount = preview
        ? preview.items.filter((i) => (resolutions[i.index] ?? 'skip') !== 'skip').length
        : 0;

    return (
        <Modal isOpen={isOpen} onClose={onClose} fullScreenOnCompact>
            <div
                role="dialog"
                aria-modal="true"
                className="bg-elevated border border-strong rounded-xl shadow-2xl w-[640px] max-h-[90dvh] overflow-hidden flex flex-col"
            >
                {/* Header */}
                <div className="flex items-center justify-between p-4 border-b border-default bg-base">
                    <div className="flex items-center gap-3">
                        {(step === 'preview' || step === 'password') && (
                            <button
                                onClick={() => setStep('picker')}
                                className="text-secondary hover:text-primary transition-colors"
                                title={t('common.back', {defaultValue: 'Back'})}
                            >
                                <ArrowLeft size={18} />
                            </button>
                        )}
                        <div className="p-2 bg-accent-primary/15 rounded-lg">
                            <Database size={20} className="text-accent" />
                        </div>
                        <div>
                            <h2 className="flex items-center gap-2 text-lg font-semibold text-primary">
                                {t('connections.importFromApp.title')}
                                <BetaBadge />
                            </h2>
                            <p className="text-xs text-secondary">
                                {step === 'picker'
                                    ? t('connections.importFromApp.subtitle')
                                    : step === 'password'
                                      ? t('connections.importPasswordModal.subtitle')
                                      : t('connections.importFromApp.previewSubtitle', {
                                            source: preview?.sourceName ?? '',
                                        })}
                            </p>
                        </div>
                    </div>
                    <button
                        onClick={onClose}
                        className="text-secondary hover:text-primary transition-colors"
                    >
                        <X size={20} />
                    </button>
                </div>

                {/* Content */}
                <div className="p-6 overflow-y-auto flex-1">
                    {/* Beta notice with a link to report problems. */}
                    <div className="mb-4 flex items-start gap-2 rounded-lg border border-accent-warning/30 bg-accent-warning/5 p-3 text-xs text-accent-warning/90">
                        <FlaskConical size={14} className="mt-0.5 shrink-0" />
                        <span>
                            {t('connections.importFromApp.betaNotice')}{' '}
                            <button
                                onClick={() => void platform.openExternalUrl(GITHUB_ISSUES_URL)}
                                className="font-medium underline underline-offset-2 hover:text-accent-warning"
                            >
                                {t('connections.importFromApp.reportIssue')}
                            </button>
                        </span>
                    </div>

                    {error && (
                        <div className="mb-4 flex items-start gap-2 rounded-lg border border-accent-error/40 bg-accent-error/10 p-3 text-sm text-accent-error">
                            <AlertTriangle size={16} className="mt-0.5 shrink-0" />
                            <span>{error}</span>
                        </div>
                    )}

                    {loading && (
                        <div className="flex items-center justify-center py-10 text-muted">
                            <Loader2 size={22} className="animate-spin" />
                        </div>
                    )}

                    {!loading && step === 'picker' && (
                        <SourcePicker
                            entries={entries}
                            query={query}
                            onQueryChange={changeQuery}
                            collapsedGroups={collapsedGroups}
                            onToggleGroup={(id, collapsed) =>
                                setCollapsedGroups((prev) => ({...prev, [id]: collapsed}))
                            }
                            selectedId={selectedId}
                            onSelect={setSelectedId}
                            includePasswords={includePasswords}
                            onTogglePasswords={setIncludePasswords}
                            onOpenSupportedSources={() =>
                                void platform.openExternalUrl(SUPPORTED_SOURCES_URL)
                            }
                        />
                    )}

                    {!loading && step === 'preview' && preview && (
                        <div className="space-y-3">
                            {preview.items.length > 0 && (
                                <BulkGroupSelector
                                    groups={connectionGroups}
                                    action={bulkAction}
                                    onActionChange={applyBulkAction}
                                    showGroup={importCount > 0}
                                    value={bulkGroup}
                                    newGroupName={bulkNewName}
                                    newGroupParent={bulkNewParent}
                                    onChange={applyBulkGroup}
                                    onNewGroupNameChange={applyBulkNewName}
                                    onNewGroupParentChange={applyBulkNewParent}
                                />
                            )}
                            <PreviewList
                                preview={preview}
                                resolutions={resolutions}
                                onChange={(index, action) =>
                                    setResolutions((prev) => ({...prev, [index]: action}))
                                }
                                groups={connectionGroups}
                                groupChoice={groupChoice}
                                newGroupName={newGroupName}
                                newGroupParent={newGroupParent}
                                onGroupChoiceChange={(index, value) =>
                                    setGroupChoice((prev) => ({...prev, [index]: value}))
                                }
                                onNewGroupNameChange={(index, value) =>
                                    setNewGroupName((prev) => ({...prev, [index]: value}))
                                }
                                onNewGroupParentChange={(index, value) =>
                                    setNewGroupParent((prev) => ({...prev, [index]: value}))
                                }
                            />
                        </div>
                    )}

                    {!loading && step === 'password' && (
                        <div className="space-y-3">
                            <div className="flex items-center gap-2 text-sm text-secondary">
                                <Lock size={15} className="text-accent shrink-0" />
                                <span>{t('connections.importPasswordModal.title')}</span>
                            </div>
                            <label className="block text-xs font-medium text-secondary">
                                {t('connections.importPasswordModal.password')}
                            </label>
                            <PasswordInput
                                value={password}
                                onChange={setPassword}
                                autoFocus
                                aria-label={t('connections.importPasswordModal.password')}
                                onKeyDown={(e) => {
                                    if (e.key === 'Enter' && password) void handleDecryptImport();
                                }}
                            />
                        </div>
                    )}
                </div>

                {/* Footer */}
                <div className="p-4 border-t border-default bg-base/50 flex justify-between gap-3">
                    {step === 'preview' && preview?.credentialsAborted ? (
                        <span className="flex items-center gap-1.5 text-xs text-accent-warning">
                            <AlertTriangle size={13} />
                            {t('connections.importFromApp.credentialsAborted')}
                        </span>
                    ) : (
                        <span />
                    )}
                    <div className="flex gap-3">
                        <button
                            onClick={onClose}
                            className="px-4 py-2 text-secondary hover:text-primary transition-colors text-sm"
                        >
                            {t('common.cancel')}
                        </button>
                        {step === 'picker' ? (
                            <button
                                onClick={handleContinue}
                                disabled={!canContinueFromPicker || loading}
                                className="px-4 py-2 bg-accent-primary hover:bg-accent-primary/90 text-inverse rounded-lg text-sm font-medium disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                            >
                                {t('common.continue', {defaultValue: 'Continue'})}
                            </button>
                        ) : step === 'password' ? (
                            <button
                                onClick={handleDecryptImport}
                                disabled={loading || !password}
                                className="px-4 py-2 bg-accent-primary hover:bg-accent-primary/90 text-inverse rounded-lg text-sm font-medium disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                            >
                                {t('connections.importPasswordModal.unlock')}
                            </button>
                        ) : (
                            <button
                                onClick={handleApply}
                                disabled={loading || importCount === 0}
                                className="px-4 py-2 bg-accent-primary hover:bg-accent-primary/90 text-inverse rounded-lg text-sm font-medium disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                            >
                                {t('connections.importFromApp.importCount', {count: importCount})}
                            </button>
                        )}
                    </div>
                </div>
            </div>
        </Modal>
    );
};

// ── Source picker step ─────────────────────────────────────────────────────

interface SourcePickerProps {
    entries: SourcePickerEntry[];
    query: string;
    onQueryChange: (query: string) => void;
    /** Groups the user collapsed; groups start expanded. */
    collapsedGroups: Record<string, boolean>;
    onToggleGroup: (id: string, collapsed: boolean) => void;
    selectedId: string | null;
    onSelect: (id: string) => void;
    includePasswords: boolean;
    onTogglePasswords: (value: boolean) => void;
    onOpenSupportedSources: () => void;
}

interface SourceButtonProps {
    source: ImportSourceInfo;
    subtitle: string;
    selected: boolean;
    onSelect: (id: string) => void;
}

const SourceButton = ({source, subtitle, selected, onSelect}: SourceButtonProps) => (
    <button
        type="button"
        onClick={() => onSelect(source.id)}
        aria-pressed={selected}
        className={clsx(
            'w-full flex items-center gap-3 rounded-xl border px-3.5 py-3 text-left transition-all focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus',
            selected
                ? 'border-accent-primary/60 bg-accent-primary/10'
                : 'border-strong bg-base hover:border-accent-primary/40',
        )}
    >
        <div className="p-2 rounded-lg bg-surface-secondary">
            <Database size={18} className="text-secondary" />
        </div>
        <div className="min-w-0">
            <p className="text-sm font-semibold text-primary">{source.displayName}</p>
            <p className="text-xs text-muted">{subtitle}</p>
        </div>
    </button>
);

const SourcePicker = ({
    entries,
    query,
    onQueryChange,
    collapsedGroups,
    onToggleGroup,
    selectedId,
    onSelect,
    includePasswords,
    onTogglePasswords,
    onOpenSupportedSources,
}: SourcePickerProps) => {
    const {t} = useTranslation();
    const searchId = useId();

    const subtitle = (s: ImportSourceInfo) => {
        if (s.id === TABULARIS_SOURCE_ID) return t('connections.importFromApp.tabularisJsonHint');
        if (s.id === PROJECT_CONFIG_SOURCE_ID)
            return t('connections.importFromApp.projectConfigHint');
        if (s.needsFile) return t('connections.importFromApp.chooseFile');
        if (!s.available && s.manualPathSupported) {
            return t('connections.importFromApp.chooseConfigPath', {
                defaultValue: 'Choose the app config folder to import',
            });
        }
        return t('connections.importFromApp.connectionsFound', {count: s.connectionCount});
    };

    const showPasswordToggle = selectedId !== TABULARIS_SOURCE_ID;

    return (
        <div className="space-y-4">
            <div className="relative">
                <label htmlFor={searchId} className="sr-only">
                    {t('connections.importFromApp.searchLabel')}
                </label>
                <Search
                    size={14}
                    aria-hidden="true"
                    className="absolute left-3 top-1/2 -translate-y-1/2 text-muted"
                />
                <input
                    id={searchId}
                    type="search"
                    autoFocus
                    value={query}
                    onChange={(e) => onQueryChange(e.target.value)}
                    placeholder={t('connections.importFromApp.searchPlaceholder')}
                    className="w-full pl-9 pr-3 py-2 bg-base border border-strong rounded-lg text-sm text-primary focus:border-focus focus:outline-none"
                />
            </div>

            <div className="space-y-1.5">
                {entries.length === 0 && query.trim() !== '' && (
                    <p className="py-6 text-center text-sm text-muted">
                        {t('connections.importFromApp.noSourcesMatch')}
                    </p>
                )}
                {entries.map((entry) => {
                    if (entry.kind === 'source') {
                        return (
                            <SourceButton
                                key={entry.source.id}
                                source={entry.source}
                                subtitle={subtitle(entry.source)}
                                selected={entry.source.id === selectedId}
                                onSelect={onSelect}
                            />
                        );
                    }
                    const expanded = !collapsedGroups[entry.id];
                    const listId = `${searchId}-${entry.id}`;
                    return (
                        <div key={entry.id} className="space-y-1.5">
                            <button
                                type="button"
                                aria-expanded={expanded}
                                aria-controls={listId}
                                onClick={() => onToggleGroup(entry.id, expanded)}
                                className="w-full flex items-center gap-3 rounded-xl border border-strong bg-base px-3.5 py-3 text-left transition-all hover:border-accent-primary/40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                            >
                                <div className="p-2 rounded-lg bg-surface-secondary">
                                    {expanded ? (
                                        <ChevronDown size={18} className="text-secondary" />
                                    ) : (
                                        <ChevronRight size={18} className="text-secondary" />
                                    )}
                                </div>
                                <div className="min-w-0">
                                    <p className="text-sm font-semibold text-primary">
                                        {entry.label}
                                    </p>
                                    <p className="text-xs text-muted">
                                        {t('connections.importFromApp.groupSourceCount', {
                                            count: entry.sources.length,
                                        })}
                                    </p>
                                </div>
                            </button>
                            <div
                                id={listId}
                                role="group"
                                aria-label={entry.label}
                                hidden={!expanded}
                                className="ml-6 space-y-1.5"
                            >
                                {entry.sources.map((s) => (
                                    <SourceButton
                                        key={s.id}
                                        source={s}
                                        subtitle={subtitle(s)}
                                        selected={s.id === selectedId}
                                        onSelect={onSelect}
                                    />
                                ))}
                            </div>
                        </div>
                    );
                })}
            </div>

            {/* The list shows only the sources found here; the wiki lists all of them. */}
            <a
                href={SUPPORTED_SOURCES_URL}
                onClick={(e) => {
                    // Open the page in the browser, not in the app window.
                    e.preventDefault();
                    onOpenSupportedSources();
                }}
                className="inline-flex items-center gap-1.5 text-xs text-accent underline underline-offset-2 hover:text-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
            >
                <ExternalLink size={12} aria-hidden="true" />
                {t('connections.importFromApp.viewAllSources')}
            </a>

            {/* Include passwords toggle */}
            {showPasswordToggle && (
                <label className="grid grid-cols-[auto_1fr] items-start gap-x-3 rounded-xl border border-strong bg-base p-3.5 cursor-pointer">
                    <input
                        type="checkbox"
                        checked={includePasswords}
                        onChange={(e) => onTogglePasswords(e.target.checked)}
                        className="mt-0.5 accent-accent-primary"
                    />
                    <span className="flex items-center gap-1.5 text-sm font-medium text-primary">
                        <KeyRound size={13} />
                        {t('connections.importFromApp.includePasswords')}
                    </span>
                    <span className="col-start-2 text-xs text-muted">
                        {t('connections.importFromApp.includePasswordsHint')}
                    </span>
                </label>
            )}
        </div>
    );
};

// ── Bulk group selector ─────────────────────────────────────────────────────

interface BulkGroupSelectorProps {
    groups: ConnectionGroup[];
    action: string;
    onActionChange: (value: string) => void;
    showGroup: boolean;
    value: string;
    newGroupName: string;
    newGroupParent: string;
    onChange: (value: string) => void;
    onNewGroupNameChange: (value: string) => void;
    onNewGroupParentChange: (value: string) => void;
}

/** Bulk controls applied to every listed connection at once: an action
 * (import / skip all) and a single destination group. */
const BulkGroupSelector = ({
    groups,
    action,
    onActionChange,
    showGroup,
    value,
    newGroupName,
    newGroupParent,
    onChange,
    onNewGroupNameChange,
    onNewGroupParentChange,
}: BulkGroupSelectorProps) => {
    const {t} = useTranslation();
    const groupTree = flattenGroupTree(groups);

    return (
        <div className="space-y-2 rounded-xl border border-accent-primary/30 bg-accent-primary/5 px-3.5 py-2.5">
            <div className="flex items-center gap-2">
                <label className="flex shrink-0 items-center gap-1.5 text-xs font-medium text-secondary">
                    <ListChecks size={13} className="text-accent" />
                    {t('connections.importFromApp.action.applyToAll')}
                </label>
                <Select
                    value={action}
                    options={[ACTION_KEEP, 'import', 'skip']}
                    labels={{
                        [ACTION_KEEP]: t('connections.importFromApp.group.keepPerConnection'),
                        import: t('connections.importFromApp.action.import'),
                        skip: t('connections.importFromApp.action.skip'),
                    }}
                    onChange={onActionChange}
                    searchable={false}
                    className="min-w-0 flex-1"
                />
            </div>
            {showGroup && (
                <>
                    <div className="flex items-center gap-2">
                        <label className="flex shrink-0 items-center gap-1.5 text-xs font-medium text-secondary">
                            <FolderPlus size={13} className="text-accent" />
                            {t('connections.importFromApp.group.applyToAll')}
                        </label>
                        <Select
                            value={value}
                            options={[
                                GROUP_KEEP,
                                GROUP_NONE,
                                ...groupTree.map((e) => e.group.id),
                                GROUP_NEW,
                            ]}
                            labels={{
                                [GROUP_KEEP]: t(
                                    'connections.importFromApp.group.keepPerConnection',
                                ),
                                [GROUP_NONE]: t('connections.importFromApp.group.none'),
                                [GROUP_NEW]: t('connections.importFromApp.group.new'),
                                ...Object.fromEntries(
                                    groupTree.map((e) => [e.group.id, e.group.name]),
                                ),
                            }}
                            indents={Object.fromEntries(
                                groupTree.map((e) => [e.group.id, e.depth]),
                            )}
                            onChange={onChange}
                            searchable={groups.length > 6}
                            className="min-w-0 flex-1"
                        />
                    </div>
                    {value === GROUP_NEW && (
                        <div className="mt-2 flex items-center gap-2">
                            <input
                                autoCorrect="off"
                                autoCapitalize="off"
                                autoComplete="off"
                                spellCheck={false}
                                type="text"
                                value={newGroupName}
                                autoFocus
                                onChange={(e) => onNewGroupNameChange(e.target.value)}
                                placeholder={t('connections.importFromApp.group.newPlaceholder')}
                                className="min-w-0 flex-1 rounded border border-strong bg-base px-3 py-2 text-sm text-primary focus:border-focus focus:outline-none"
                            />
                            <label className="shrink-0 text-xs text-muted">
                                {t('connections.importFromApp.group.parentLabel')}
                            </label>
                            <Select
                                value={newGroupParent}
                                options={[GROUP_NONE, ...groupTree.map((e) => e.group.id)]}
                                labels={{
                                    [GROUP_NONE]: t('connections.importFromApp.group.parentNone'),
                                    ...Object.fromEntries(
                                        groupTree.map((e) => [e.group.id, e.group.name]),
                                    ),
                                }}
                                indents={Object.fromEntries(
                                    groupTree.map((e) => [e.group.id, e.depth]),
                                )}
                                onChange={onNewGroupParentChange}
                                searchable={groups.length > 6}
                                className="min-w-0 flex-1"
                            />
                        </div>
                    )}
                </>
            )}
        </div>
    );
};

// ── Preview step ───────────────────────────────────────────────────────────

interface PreviewListProps {
    preview: ImportPreview;
    resolutions: Record<number, ImportAction>;
    onChange: (index: number, action: ImportAction) => void;
    groups: ConnectionGroup[];
    groupChoice: Record<number, string>;
    newGroupName: Record<number, string>;
    newGroupParent: Record<number, string>;
    onGroupChoiceChange: (index: number, value: string) => void;
    onNewGroupNameChange: (index: number, value: string) => void;
    onNewGroupParentChange: (index: number, value: string) => void;
}

const PreviewList = ({
    preview,
    resolutions,
    onChange,
    groups,
    groupChoice,
    newGroupName,
    newGroupParent,
    onGroupChoiceChange,
    onNewGroupNameChange,
    onNewGroupParentChange,
}: PreviewListProps) => {
    const {t} = useTranslation();

    return (
        <div className="space-y-2">
            {preview.items.map((item) => (
                <PreviewRow
                    key={item.index}
                    item={item}
                    action={resolutions[item.index] ?? 'skip'}
                    onChange={(action) => onChange(item.index, action)}
                    groups={groups}
                    groupChoice={groupChoice[item.index] ?? GROUP_NONE}
                    newGroupName={newGroupName[item.index] ?? ''}
                    newGroupParent={newGroupParent[item.index] ?? GROUP_NONE}
                    onGroupChoiceChange={(value) => onGroupChoiceChange(item.index, value)}
                    onNewGroupNameChange={(value) => onNewGroupNameChange(item.index, value)}
                    onNewGroupParentChange={(value) => onNewGroupParentChange(item.index, value)}
                />
            ))}
            {preview.items.length === 0 && (
                <p className="py-6 text-center text-sm text-muted">
                    {t('connections.importFromApp.noConnections')}
                </p>
            )}
        </div>
    );
};

interface PreviewRowProps {
    item: ImportItem;
    action: ImportAction;
    onChange: (action: ImportAction) => void;
    groups: ConnectionGroup[];
    groupChoice: string;
    newGroupName: string;
    newGroupParent: string;
    onGroupChoiceChange: (value: string) => void;
    onNewGroupNameChange: (value: string) => void;
    onNewGroupParentChange: (value: string) => void;
}

const PreviewRow = ({
    item,
    action,
    onChange,
    groups,
    groupChoice,
    newGroupName,
    newGroupParent,
    onGroupChoiceChange,
    onNewGroupNameChange,
    onNewGroupParentChange,
}: PreviewRowProps) => {
    const {t} = useTranslation();
    const isDuplicate = item.status.kind === 'duplicate';
    const warnings = item.status.kind === 'ready' ? undefined : item.status.warnings;
    const endpoint =
        item.unixSocketPath?.trim() || (item.port ? `${item.host}:${item.port}` : item.host);
    const ssh = item.sshEndpoint;
    const groupTree = flattenGroupTree(groups);

    return (
        <div className="rounded-xl border border-strong bg-base px-3.5 py-2.5">
            <div className="flex items-center gap-3">
                <StatusBadge item={item} />
                <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium text-primary">
                        {item.name}
                        {item.hasPassword && (
                            <Lock size={11} className="ml-1.5 inline text-accent-success" />
                        )}
                    </p>
                    <p className="text-xs text-muted [overflow-wrap:anywhere]">
                        {item.driverId}
                        {' · '}
                        {ssh && `SSH ${ssh.user ? `${ssh.user}@` : ''}${ssh.host}:${ssh.port} → `}
                        {endpoint}
                        {item.database ? ` / ${item.database}` : ''}
                        {item.groupName ? `  ·  ${item.groupName}` : ''}
                    </p>
                    {warnings && warnings.length > 0 && (
                        <p className="mt-0.5 break-words text-xs text-accent-warning">
                            {warnings.join(' · ')}
                        </p>
                    )}
                    {isDuplicate && item.status.kind === 'duplicate' && (
                        <p className="mt-0.5 text-xs text-accent">
                            {t('connections.importFromApp.duplicateOf', {
                                name: item.status.existingName,
                            })}
                        </p>
                    )}
                </div>

                {/* Per-item action selector */}
                <Select
                    value={action}
                    options={isDuplicate ? ['import', 'skip', 'replace'] : ['import', 'skip']}
                    labels={{
                        import: t('connections.importFromApp.action.import'),
                        skip: t('connections.importFromApp.action.skip'),
                        replace: t('connections.importFromApp.action.replace'),
                    }}
                    onChange={(value) => onChange(value as ImportAction)}
                    searchable={false}
                    className="w-32 shrink-0"
                />
            </div>

            {/* Group assignment — only for connections being imported as new. */}
            {action === 'import' && (
                <div className="mt-2 flex items-center gap-2 pl-9">
                    <label className="flex shrink-0 items-center gap-1.5 text-xs text-muted">
                        <FolderPlus size={13} />
                        {t('connections.importFromApp.group.label')}
                    </label>
                    <Select
                        value={groupChoice}
                        options={[GROUP_NONE, ...groupTree.map((e) => e.group.id), GROUP_NEW]}
                        labels={{
                            [GROUP_NONE]: t('connections.importFromApp.group.none'),
                            [GROUP_NEW]: t('connections.importFromApp.group.new'),
                            ...Object.fromEntries(groupTree.map((e) => [e.group.id, e.group.name])),
                        }}
                        indents={Object.fromEntries(groupTree.map((e) => [e.group.id, e.depth]))}
                        onChange={onGroupChoiceChange}
                        searchable={groups.length > 6}
                        className="min-w-0 flex-1"
                    />
                    {groupChoice === GROUP_NEW && (
                        <>
                            <input
                                autoCorrect="off"
                                autoCapitalize="off"
                                autoComplete="off"
                                spellCheck={false}
                                type="text"
                                value={newGroupName}
                                onChange={(e) => onNewGroupNameChange(e.target.value)}
                                placeholder={t('connections.importFromApp.group.newPlaceholder')}
                                className="min-w-0 flex-1 rounded border border-strong bg-base px-3 py-2 text-sm text-primary focus:border-focus focus:outline-none"
                            />
                            <span className="shrink-0 text-xs text-muted">
                                {t('connections.importFromApp.group.parentLabel')}
                            </span>
                            <Select
                                value={newGroupParent}
                                options={[GROUP_NONE, ...groupTree.map((e) => e.group.id)]}
                                labels={{
                                    [GROUP_NONE]: t('connections.importFromApp.group.parentNone'),
                                    ...Object.fromEntries(
                                        groupTree.map((e) => [e.group.id, e.group.name]),
                                    ),
                                }}
                                indents={Object.fromEntries(
                                    groupTree.map((e) => [e.group.id, e.depth]),
                                )}
                                onChange={onNewGroupParentChange}
                                searchable={groups.length > 6}
                                className="w-44 min-w-0 shrink-0"
                            />
                        </>
                    )}
                </div>
            )}
        </div>
    );
};

const StatusBadge = ({item}: {item: ImportItem}) => {
    if (item.status.kind === 'duplicate') {
        return <Copy size={16} className="shrink-0 text-accent" />;
    }
    if (item.status.kind === 'warnings') {
        return <AlertTriangle size={16} className="shrink-0 text-accent-warning" />;
    }
    return <CheckCircle2 size={16} className="shrink-0 text-accent-success" />;
};
