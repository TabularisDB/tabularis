import {useCallback, useEffect, useId, useMemo, useState} from 'react';
import {useTranslation} from 'react-i18next';
import {bindPlatformConfirm} from '@/platform/dialogs';
import {usePlatformCapabilities} from '@/hooks/usePlatformCapabilities';
import clsx from 'clsx';
import {
    Globe,
    KeyRound,
    Loader2,
    Lock,
    Plus,
    RefreshCw,
    Search,
    Table2,
    Trash2,
    UserRound,
    X,
} from 'lucide-react';
import {useDatabase} from '@/hooks/useDatabase';
import {toErrorMessage} from '@/utils/errors';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import {Select} from '@/components/ui/Select';
import type {DbPrivilegeCatalog, DbUserGrantSet, DbUserInfo} from '@/api/contract';

interface PrivilegeScope {
    database: string | null;
    schema: string | null;
    table: string | null;
}

const scopeKey = (s: Pick<DbUserGrantSet, 'database' | 'schema' | 'table'>) =>
    JSON.stringify([s.database ?? null, s.schema ?? null, s.table ?? null]);

interface Props {
    connectionId: string;
    isActive: boolean;
}

/**
 * One editable scope (global / database / schema / table): checkboxes reflect
 * the account's current privileges; toggling builds a grant/revoke diff
 * applied on demand.
 */
function ScopeCard({
    scope,
    original,
    catalog,
    busy,
    onApply,
}: {
    scope: PrivilegeScope;
    original: string[];
    catalog: DbPrivilegeCatalog;
    busy: boolean;
    onApply: (scope: PrivilegeScope, toGrant: string[], toRevoke: string[]) => Promise<boolean>;
}) {
    const {t} = useTranslation();
    const supportsHost = catalog.supports_host ?? true;
    // The parent keys this card on scope + original privileges, so a refresh
    // after an apply remounts it with a fresh initial state — no sync effect.
    const [checked, setChecked] = useState<Set<string>>(new Set(original));

    const isGlobal = scope.database === null && scope.schema === null && scope.table === null;
    const isSchema = scope.schema !== null && scope.table === null;
    const isDatabase = scope.database !== null && scope.schema === null && scope.table === null;

    const options = isGlobal
        ? supportsHost
            ? [...catalog.database, ...catalog.global]
            : catalog.global
        : isDatabase
          ? catalog.database
          : isSchema
            ? (catalog.schema ?? [])
            : catalog.table;

    const toGrant = [...checked].filter((p) => !original.includes(p));
    const toRevoke = original.filter((p) => !checked.has(p));
    const dirty = toGrant.length > 0 || toRevoke.length > 0;

    const title = isGlobal
        ? supportsHost
            ? t('userManagement.globalScope')
            : t('userManagement.roleAttributesScope')
        : isDatabase
          ? supportsHost
              ? scope.database
              : t('userManagement.databaseScope', {database: scope.database})
          : isSchema
            ? t('userManagement.schemaScope', {schema: scope.schema})
            : scope.schema
              ? `${scope.schema}.${scope.table}`
              : `${scope.database}.${scope.table}`;

    return (
        <div className="rounded-lg border border-default bg-elevated p-3 space-y-2.5">
            <div className="flex items-center gap-2">
                {isGlobal ? (
                    <Globe size={13} className="text-accent shrink-0" />
                ) : (
                    <Table2 size={13} className="text-muted shrink-0" />
                )}
                <span className="text-xs font-semibold text-primary truncate">{title}</span>
                <div className="ms-auto flex items-center gap-2">
                    {dirty && (
                        <button
                            onClick={() => setChecked(new Set(original))}
                            className="text-[11px] text-muted hover:text-primary transition-colors"
                        >
                            {t('common.cancel')}
                        </button>
                    )}
                    <button
                        onClick={() => void onApply(scope, toGrant, toRevoke)}
                        disabled={!dirty || busy}
                        className="px-2.5 py-1 rounded-md bg-accent-primary hover:bg-accent-primary/90 disabled:opacity-40 text-inverse text-[11px] transition-colors"
                    >
                        {t('userManagement.apply')}
                    </button>
                </div>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-x-4 gap-y-1.5">
                {options.map((p) => {
                    const isChecked = checked.has(p);
                    const changed = isChecked !== original.includes(p);
                    return (
                        <label
                            key={p}
                            className={clsx(
                                'flex items-center gap-2 text-xs cursor-pointer select-none',
                                changed
                                    ? 'text-accent-warning'
                                    : 'text-secondary hover:text-primary',
                            )}
                        >
                            <input
                                type="checkbox"
                                checked={isChecked}
                                onChange={() =>
                                    setChecked((prev) => {
                                        const next = new Set(prev);
                                        if (next.has(p)) next.delete(p);
                                        else next.add(p);
                                        return next;
                                    })
                                }
                            />
                            {p}
                        </label>
                    );
                })}
            </div>
        </div>
    );
}

/**
 * Server account management tab (users & privileges). Shown for drivers with
 * the `user_management` capability. Lists accounts; per account, the parsed
 * grants render as one editable card per scope (global / database / table)
 * where checking grants and unchecking revokes. Grants the dialect cannot
 * model that way (roles, column-level) remain visible in the raw list.
 */
export function UserManagementView({connectionId, isActive}: Props) {
    const platform = usePlatformCapabilities();
    const confirm = bindPlatformConfirm(platform);
    const client = useTabularisClient();
    const {t} = useTranslation();
    const {selectedDatabases} = useDatabase();

    const [users, setUsers] = useState<DbUserInfo[]>([]);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [filter, setFilter] = useState('');
    const [selected, setSelected] = useState<DbUserInfo | null>(null);

    const [grants, setGrants] = useState<string[]>([]);
    const [grantSets, setGrantSets] = useState<DbUserGrantSet[]>([]);
    const [extraScopes, setExtraScopes] = useState<PrivilegeScope[]>([]);
    const [grantsLoading, setGrantsLoading] = useState(false);
    const [grantsError, setGrantsError] = useState<string | null>(null);

    const [actionError, setActionError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);

    const [catalog, setCatalog] = useState<DbPrivilegeCatalog>({
        database: [],
        global: [],
        table: [],
        schema: [],
        supports_host: true,
    });
    const supportsHost = catalog.supports_host ?? true;
    const hasSchemas = (catalog.schema?.length ?? 0) > 0;
    const formatAccount = useCallback(
        (u: Pick<DbUserInfo, 'user' | 'host'>) => (supportsHost ? `${u.user}@${u.host}` : u.user),
        [supportsHost],
    );

    // Create-user form
    const schemaInputId = useId();
    const [creating, setCreating] = useState(false);
    const [newUser, setNewUser] = useState('');
    const [newHost, setNewHost] = useState('%');
    const [newPassword, setNewPassword] = useState('');
    const [newCanLogin, setNewCanLogin] = useState(true);
    const [newScopeDb, setNewScopeDb] = useState('');
    const [newPrivs, setNewPrivs] = useState<Set<string>>(new Set());

    // Change-password form
    const [changingPassword, setChangingPassword] = useState(false);
    const [password, setPassword] = useState('');

    // Add-scope form
    const [addingScope, setAddingScope] = useState(false);
    const [addScopeKind, setAddScopeKind] = useState<'database' | 'schema'>('database');
    const [addDb, setAddDb] = useState('');
    const [addSchema, setAddSchema] = useState('');
    const [addTable, setAddTable] = useState('');

    useEffect(() => {
        client
            .call('get_db_privilege_catalog', {connectionId})
            .then(setCatalog)
            .catch((e: unknown) => {
                console.error('Failed to load privilege catalog:', e);
            });
    }, [client, connectionId]);

    const refreshUsers = useCallback((): Promise<DbUserInfo[] | null> => {
        setLoading(true);
        setLoadError(null);
        return client
            .call('get_db_users', {connectionId})
            .then((list) => {
                setUsers(list);
                return list;
            })
            .catch((e: unknown) => {
                setLoadError(toErrorMessage(e));
                return null;
            })
            .finally(() => setLoading(false));
    }, [client, connectionId]);

    useEffect(() => {
        refreshUsers();
    }, [refreshUsers]);

    const refreshGrants = useCallback(
        (account: Pick<DbUserInfo, 'user' | 'host'>) => {
            setGrantsLoading(true);
            setGrantsError(null);
            const target = {
                connectionId,
                user: account.user,
                host: account.host,
            };
            return Promise.all([
                client.call('get_db_user_grants', target),
                client.call('get_db_user_privileges', target),
            ])
                .then(([lines, sets]) => {
                    setGrants(lines);
                    setGrantSets(sets);
                })
                .catch((e: unknown) => setGrantsError(toErrorMessage(e)))
                .finally(() => setGrantsLoading(false));
        },
        [client, connectionId],
    );

    const selectedUser = selected?.user ?? null;
    const selectedHost = selected?.host ?? null;

    useEffect(() => {
        setExtraScopes([]);
        setAddingScope(false);
        if (selectedUser !== null && selectedHost !== null) {
            refreshGrants({user: selectedUser, host: selectedHost});
        } else {
            setGrants([]);
            setGrantSets([]);
        }
    }, [selectedUser, selectedHost, refreshGrants]);

    const filteredUsers = useMemo(() => {
        const q = filter.trim().toLowerCase();
        if (!q) return users;
        return users.filter((u) => formatAccount(u).toLowerCase().includes(q));
    }, [users, filter, formatAccount]);

    // Cards to render: the global scope always, then every scope carrying
    // grants, then scopes added locally in this session.
    const scopeCards = useMemo(() => {
        const cards: {
            scope: PrivilegeScope;
            original: string[];
        }[] = [{scope: {database: null, schema: null, table: null}, original: []}];
        for (const s of grantSets) {
            const normalized: PrivilegeScope = {
                database: s.database ?? null,
                schema: s.schema ?? null,
                table: s.table ?? null,
            };
            const existing = cards.find((c) => scopeKey(c.scope) === scopeKey(normalized));
            if (existing) existing.original = s.privileges;
            else
                cards.push({
                    scope: normalized,
                    original: s.privileges,
                });
        }
        for (const s of extraScopes) {
            if (!cards.some((c) => scopeKey(c.scope) === scopeKey(s))) {
                cards.push({scope: s, original: []});
            }
        }
        return cards;
    }, [grantSets, extraScopes]);

    const runAction = async (action: () => Promise<void>): Promise<boolean> => {
        setActionError(null);
        setBusy(true);
        try {
            await action();
            return true;
        } catch (e) {
            setActionError(toErrorMessage(e));
            return false;
        } finally {
            setBusy(false);
        }
    };

    const handleCreate = () =>
        runAction(async () => {
            const user = newUser.trim();
            const host = supportsHost ? newHost.trim() || '%' : '';
            await client.call('create_db_user', {
                connectionId,
                user,
                host,
                password: newPassword,
                ...(supportsHost ? {} : {login: newCanLogin}),
            });
            // Initial privileges, scoped to the chosen database (or globally
            // when the field is left empty on purpose). Never emit `LOGIN`
            // when "Can log in" is unchecked so creation keeps `login: false`.
            const initialPrivileges =
                supportsHost || newCanLogin
                    ? [...newPrivs]
                    : [...newPrivs].filter((p) => p !== 'LOGIN');
            if (initialPrivileges.length > 0) {
                await client.call('apply_db_user_privileges', {
                    connectionId,
                    user,
                    host,
                    database: newScopeDb.trim() || null,
                    table: null,
                    privileges: initialPrivileges,
                    grant: true,
                });
            }
            setCreating(false);
            setNewUser('');
            setNewHost('%');
            setNewPassword('');
            setNewCanLogin(true);
            setNewScopeDb('');
            setNewPrivs(new Set());
            const refreshedUsers = await refreshUsers();
            const created = refreshedUsers?.find((u) => u.user === user && u.host === host);
            setSelected(
                created ?? {
                    user,
                    host,
                    locked: supportsHost ? false : !newCanLogin,
                    ...(supportsHost ? {} : {can_login: newCanLogin}),
                },
            );
        });

    const handleDrop = async (account: DbUserInfo) => {
        const ok = await confirm(
            t('userManagement.dropConfirm', {
                account: formatAccount(account),
            }),
            {title: t('userManagement.dropTitle'), kind: 'warning'},
        );
        if (!ok) return;
        await runAction(async () => {
            await client.call('drop_db_user', {
                connectionId,
                user: account.user,
                host: account.host,
            });
            if (selected?.user === account.user && selected?.host === account.host) {
                setSelected(null);
            }
            await refreshUsers();
        });
    };

    const handleChangePassword = () =>
        runAction(async () => {
            if (!selected) return;
            await client.call('set_db_user_password', {
                connectionId,
                user: selected.user,
                host: selected.host,
                password,
            });
            setChangingPassword(false);
            setPassword('');
        });

    const handleApplyScope = async (
        scope: PrivilegeScope,
        toGrant: string[],
        toRevoke: string[],
    ): Promise<boolean> => {
        if (!selected) return false;
        const scopeLabel =
            scope.database === null && scope.schema === null && scope.table === null
                ? supportsHost
                    ? '*.*'
                    : t('userManagement.roleAttributesLabel')
                : scope.schema !== null && scope.table === null
                  ? `SCHEMA ${scope.schema}`
                  : scope.table === null
                    ? supportsHost
                        ? `${scope.database}.*`
                        : `DATABASE ${scope.database}`
                    : scope.schema !== null
                      ? `${scope.schema}.${scope.table}`
                      : `${scope.database}.${scope.table}`;
        if (toRevoke.length > 0) {
            const ok = await confirm(
                t('userManagement.revokeConfirm', {
                    account: formatAccount(selected),
                    privileges: toRevoke.join(', '),
                    scope: scopeLabel,
                }),
                {title: t('userManagement.revokeTitle'), kind: 'warning'},
            );
            if (!ok) return false;
        }
        return runAction(async () => {
            const base = {
                connectionId,
                user: selected.user,
                host: selected.host,
                database: scope.database,
                ...(scope.schema !== null ? {schema: scope.schema} : {}),
                table: scope.table,
            };
            // Revoke first: switching away from ALL PRIVILEGES is expressed as
            // "revoke ALL, grant the subset", which only works in this order.
            if (toRevoke.length > 0) {
                await client.call('apply_db_user_privileges', {
                    ...base,
                    privileges: toRevoke,
                    grant: false,
                });
            }
            if (toGrant.length > 0) {
                await client.call('apply_db_user_privileges', {
                    ...base,
                    privileges: toGrant,
                    grant: true,
                });
            }
            const isGlobalScope =
                scope.database === null && scope.schema === null && scope.table === null;
            if (isGlobalScope && !supportsHost) {
                const [, updatedUsers] = await Promise.all([
                    refreshGrants(selected),
                    refreshUsers(),
                ]);
                const updated = updatedUsers?.find(
                    (u) => u.user === selected.user && u.host === selected.host,
                );
                if (updated) {
                    setSelected(updated);
                }
            } else {
                await refreshGrants(selected);
            }
        });
    };

    if (!isActive) return null;

    return (
        <div className="flex-1 flex min-h-0 overflow-hidden bg-base">
            {/* Left: account list */}
            <div className="w-72 shrink-0 border-e border-default flex flex-col min-h-0">
                <div className="flex items-center gap-2 p-2 border-b border-default">
                    <div className="relative flex-1">
                        <Search
                            size={12}
                            className="absolute start-2 top-1/2 -translate-y-1/2 text-muted"
                        />
                        <input
                            autoCorrect="off"
                            autoCapitalize="off"
                            autoComplete="off"
                            type="text"
                            value={filter}
                            onChange={(e) => setFilter(e.target.value)}
                            placeholder={t('userManagement.filterPlaceholder')}
                            spellCheck={false}
                            className="w-full ps-7 pe-2 py-1.5 bg-elevated border border-strong rounded-md text-xs text-primary placeholder:text-muted focus:border-focus focus:outline-none"
                        />
                    </div>
                    <button
                        onClick={() => refreshUsers()}
                        title={t('common.refresh')}
                        className="p-1.5 rounded-md text-muted hover:text-primary hover:bg-surface-secondary transition-colors"
                    >
                        <RefreshCw size={13} className={clsx(loading && 'animate-spin')} />
                    </button>
                    <button
                        onClick={() => {
                            setCreating(true);
                            setActionError(null);
                        }}
                        title={t('userManagement.newUser')}
                        className="p-1.5 rounded-md text-accent hover:bg-surface-secondary transition-colors"
                    >
                        <Plus size={14} />
                    </button>
                </div>

                <div className="flex-1 overflow-y-auto py-1">
                    {loadError && (
                        <p className="text-xs text-accent-error px-3 py-2 break-words">
                            {t('userManagement.loadError')} {loadError}
                        </p>
                    )}
                    {!loadError && !loading && filteredUsers.length === 0 && (
                        <p className="text-xs text-muted px-3 py-2">
                            {t('userManagement.noUsers')}
                        </p>
                    )}
                    {filteredUsers.map((u) => {
                        const isSel = selected?.user === u.user && selected?.host === u.host;
                        return (
                            <button
                                key={`${u.user}@${u.host}`}
                                onClick={() => {
                                    setSelected(u);
                                    setActionError(null);
                                    setChangingPassword(false);
                                }}
                                className={clsx(
                                    'w-full flex items-center gap-2 px-3 py-1.5 text-start transition-colors',
                                    isSel
                                        ? 'bg-accent-primary/15 text-primary'
                                        : 'text-secondary hover:bg-surface-secondary',
                                )}
                            >
                                <UserRound size={13} className="text-muted shrink-0" />
                                <span className="text-xs truncate flex-1">
                                    <bdi>
                                        {u.user}
                                        {supportsHost && (
                                            <span className="text-muted">@{u.host}</span>
                                        )}
                                    </bdi>
                                </span>
                                {u.can_login === false && (
                                    <span className="text-[10px] px-1 py-0.5 rounded bg-surface-secondary text-muted shrink-0">
                                        {t('userManagement.noLogin')}
                                    </span>
                                )}
                                {u.is_superuser && (
                                    <span className="text-[10px] px-1 py-0.5 rounded bg-accent-primary/15 text-accent shrink-0">
                                        {t('userManagement.superuser')}
                                    </span>
                                )}
                                {u.locked && u.can_login === undefined && (
                                    <Lock
                                        size={11}
                                        className="text-accent-warning shrink-0"
                                        aria-label={t('userManagement.locked')}
                                    />
                                )}
                            </button>
                        );
                    })}
                </div>
            </div>

            {/* Right: details */}
            <div className="flex-1 min-w-0 overflow-y-auto p-4 space-y-5">
                {creating && (
                    <div className="max-w-2xl p-3 rounded-lg border border-strong bg-elevated space-y-3">
                        <div className="flex items-center justify-between">
                            <h3 className="text-sm font-semibold text-primary">
                                {t('userManagement.newUser')}
                            </h3>
                            <button
                                onClick={() => setCreating(false)}
                                aria-label={t('common.cancel')}
                                className="p-1 rounded-md text-muted hover:text-primary transition-colors"
                            >
                                <X size={13} />
                            </button>
                        </div>
                        <div dir="ltr" className="flex items-center gap-2 max-w-md">
                            <input
                                autoCorrect="off"
                                autoCapitalize="off"
                                autoComplete="off"
                                type="text"
                                value={newUser}
                                onChange={(e) => setNewUser(e.target.value)}
                                placeholder={t('userManagement.userPlaceholder')}
                                autoFocus
                                spellCheck={false}
                                className="flex-1 px-2 py-1.5 bg-base border border-strong rounded-md text-xs text-primary placeholder:text-muted focus:border-focus focus:outline-none"
                            />
                            {supportsHost && (
                                <>
                                    <span className="text-muted text-xs">@</span>
                                    <input
                                        autoCorrect="off"
                                        autoCapitalize="off"
                                        autoComplete="off"
                                        type="text"
                                        value={newHost}
                                        onChange={(e) => setNewHost(e.target.value)}
                                        placeholder="%"
                                        spellCheck={false}
                                        className="w-28 px-2 py-1.5 bg-base border border-strong rounded-md text-xs text-primary placeholder:text-muted focus:border-focus focus:outline-none"
                                    />
                                </>
                            )}
                        </div>
                        <input
                            autoCorrect="off"
                            autoCapitalize="off"
                            autoComplete="off"
                            spellCheck={false}
                            type="password"
                            value={newPassword}
                            onChange={(e) => setNewPassword(e.target.value)}
                            placeholder={t('userManagement.passwordPlaceholder')}
                            className="w-full max-w-md px-2 py-1.5 bg-base border border-strong rounded-md text-xs text-primary placeholder:text-muted focus:border-focus focus:outline-none"
                        />
                        {!supportsHost && (
                            <label className="flex items-center gap-2 text-xs text-secondary cursor-pointer select-none">
                                <input
                                    type="checkbox"
                                    checked={newCanLogin}
                                    onChange={(e) => {
                                        const canLogin = e.target.checked;
                                        setNewCanLogin(canLogin);
                                        if (!canLogin) {
                                            setNewPrivs((prev) => {
                                                if (!prev.has('LOGIN')) return prev;
                                                const next = new Set(prev);
                                                next.delete('LOGIN');
                                                return next;
                                            });
                                        }
                                    }}
                                />
                                {t('userManagement.canLogin')}
                            </label>
                        )}

                        {/* Initial privileges (optional) */}
                        <div className="space-y-2 pt-1 border-t border-default/60">
                            <p className="text-[11px] text-muted">
                                {supportsHost
                                    ? t('userManagement.initialPrivilegesHint')
                                    : t('userManagement.initialPrivilegesHintRole')}
                            </p>
                            <div className="flex items-center gap-2 max-w-md">
                                <label className="text-xs text-muted shrink-0">
                                    {t('userManagement.scope')}
                                </label>
                                <input
                                    autoCorrect="off"
                                    autoCapitalize="off"
                                    autoComplete="off"
                                    type="text"
                                    value={newScopeDb}
                                    onChange={(e) => {
                                        const nextDb = e.target.value;
                                        setNewScopeDb(nextDb);
                                        const allowed =
                                            nextDb.trim() === ''
                                                ? supportsHost
                                                    ? [...catalog.database, ...catalog.global]
                                                    : catalog.global
                                                : catalog.database;
                                        setNewPrivs(
                                            (prev) =>
                                                new Set(
                                                    [...prev].filter((p) => allowed.includes(p)),
                                                ),
                                        );
                                    }}
                                    list="user-mgmt-databases"
                                    placeholder={
                                        supportsHost
                                            ? t('userManagement.scopePlaceholder')
                                            : t('userManagement.scopePlaceholderRole')
                                    }
                                    spellCheck={false}
                                    className="flex-1 px-2 py-1.5 bg-base border border-strong rounded-md text-xs text-primary placeholder:text-muted focus:border-focus focus:outline-none"
                                />
                            </div>
                            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-x-4 gap-y-1.5">
                                {(newScopeDb.trim() === ''
                                    ? supportsHost
                                        ? [...catalog.database, ...catalog.global]
                                        : catalog.global
                                    : catalog.database
                                ).map((p) => {
                                    const loginDisabled =
                                        !supportsHost && !newCanLogin && p === 'LOGIN';
                                    return (
                                        <label
                                            key={p}
                                            className={clsx(
                                                'flex items-center gap-2 text-xs select-none',
                                                loginDisabled
                                                    ? 'text-muted cursor-not-allowed opacity-60'
                                                    : 'text-secondary cursor-pointer hover:text-primary',
                                            )}
                                        >
                                            <input
                                                type="checkbox"
                                                disabled={loginDisabled}
                                                checked={newPrivs.has(p)}
                                                onChange={() =>
                                                    setNewPrivs((prev) => {
                                                        const next = new Set(prev);
                                                        if (next.has(p)) next.delete(p);
                                                        else next.add(p);
                                                        return next;
                                                    })
                                                }
                                            />
                                            {p}
                                        </label>
                                    );
                                })}
                            </div>
                        </div>

                        <div className="flex justify-end">
                            <button
                                onClick={() => void handleCreate()}
                                disabled={busy || !newUser.trim()}
                                className="px-3 py-1.5 rounded-md bg-accent-primary hover:bg-accent-primary/90 disabled:opacity-50 text-inverse text-xs transition-colors"
                            >
                                {t('userManagement.create')}
                            </button>
                        </div>
                    </div>
                )}

                {!selected && !creating && (
                    <div className="h-full flex items-center justify-center">
                        <p className="text-sm text-muted">{t('userManagement.selectPrompt')}</p>
                    </div>
                )}

                {selected && (
                    <>
                        {/* Header + account actions */}
                        <div className="flex items-center gap-3 flex-wrap">
                            <h2 className="text-base font-semibold text-primary">
                                <bdi>
                                    {selected.user}
                                    {supportsHost && (
                                        <span className="text-muted">@{selected.host}</span>
                                    )}
                                </bdi>
                            </h2>
                            {selected.can_login === false && (
                                <span className="text-[11px] px-1.5 py-0.5 rounded bg-surface-secondary text-muted">
                                    {t('userManagement.noLogin')}
                                </span>
                            )}
                            {selected.is_superuser && (
                                <span className="text-[11px] px-1.5 py-0.5 rounded bg-accent-primary/15 text-accent">
                                    {t('userManagement.superuser')}
                                </span>
                            )}
                            {selected.locked && selected.can_login === undefined && (
                                <span className="flex items-center gap-1 text-[11px] text-accent-warning">
                                    <Lock size={11} /> {t('userManagement.locked')}
                                </span>
                            )}
                            <div className="flex items-center gap-1 ms-auto">
                                <button
                                    onClick={() => {
                                        setChangingPassword((v) => !v);
                                        setPassword('');
                                        setActionError(null);
                                    }}
                                    className="flex items-center gap-1.5 px-2 py-1 rounded-md text-xs text-secondary hover:text-primary hover:bg-surface-secondary border border-default transition-colors"
                                >
                                    <KeyRound size={12} />
                                    {t('userManagement.changePassword')}
                                </button>
                                <button
                                    onClick={() => void handleDrop(selected)}
                                    disabled={busy}
                                    className="flex items-center gap-1.5 px-2 py-1 rounded-md text-xs text-accent-error hover:bg-accent-error/15 border border-default transition-colors disabled:opacity-50"
                                >
                                    <Trash2 size={12} />
                                    {t('userManagement.dropUser')}
                                </button>
                            </div>
                        </div>

                        {changingPassword && (
                            <div className="max-w-md flex items-center gap-2">
                                <input
                                    autoCorrect="off"
                                    autoCapitalize="off"
                                    autoComplete="off"
                                    spellCheck={false}
                                    type="password"
                                    value={password}
                                    onChange={(e) => setPassword(e.target.value)}
                                    placeholder={t('userManagement.newPasswordPlaceholder')}
                                    autoFocus
                                    className="flex-1 px-2 py-1.5 bg-elevated border border-strong rounded-md text-xs text-primary placeholder:text-muted focus:border-focus focus:outline-none"
                                />
                                <button
                                    onClick={() => void handleChangePassword()}
                                    disabled={busy || password.length === 0}
                                    className="px-3 py-1.5 rounded-md bg-accent-primary hover:bg-accent-primary/90 disabled:opacity-50 text-inverse text-xs transition-colors"
                                >
                                    {t('common.save')}
                                </button>
                            </div>
                        )}

                        {/* Privilege editor: one card per scope */}
                        <section className="space-y-3">
                            <div className="flex items-center gap-2">
                                <h3 className="text-xs font-semibold text-secondary uppercase tracking-wide">
                                    {t('userManagement.privileges')}
                                </h3>
                                {busy && <Loader2 size={13} className="animate-spin text-muted" />}
                                <button
                                    onClick={() => setAddingScope((v) => !v)}
                                    className="ms-auto flex items-center gap-1 text-[11px] text-accent transition-colors"
                                >
                                    <Plus size={11} />
                                    {t('userManagement.addScope')}
                                </button>
                            </div>

                            {addingScope && (
                                <div className="flex items-center gap-2 flex-wrap max-w-xl p-2 rounded-lg border border-strong bg-elevated">
                                    {hasSchemas && (
                                        <Select
                                            ariaLabel={t('userManagement.scopeType')}
                                            value={addScopeKind}
                                            options={['database', 'schema']}
                                            labels={{
                                                database: t('userManagement.scopeDatabaseOption'),
                                                schema: t('userManagement.scopeSchemaOption'),
                                            }}
                                            onChange={(value) =>
                                                setAddScopeKind(value as 'database' | 'schema')
                                            }
                                            variant="toolbar"
                                            searchable={false}
                                            triggerClassName="py-1.5 rounded-md border-strong text-primary"
                                        />
                                    )}
                                    {(!hasSchemas || addScopeKind === 'database') && (
                                        <input
                                            autoCorrect="off"
                                            autoCapitalize="off"
                                            autoComplete="off"
                                            type="text"
                                            value={addDb}
                                            onChange={(e) => setAddDb(e.target.value)}
                                            list="user-mgmt-databases"
                                            placeholder={t('userManagement.databasePlaceholder')}
                                            autoFocus
                                            spellCheck={false}
                                            className="w-44 px-2 py-1.5 bg-base border border-strong rounded-md text-xs text-primary placeholder:text-muted focus:border-focus focus:outline-none"
                                        />
                                    )}
                                    {hasSchemas && addScopeKind === 'schema' && (
                                        <>
                                            <label htmlFor={schemaInputId} className="sr-only">
                                                {t('userManagement.scopeSchemaOption')}
                                            </label>
                                            <input
                                                id={schemaInputId}
                                                autoCorrect="off"
                                                autoCapitalize="off"
                                                autoComplete="off"
                                                type="text"
                                                value={addSchema}
                                                onChange={(e) => setAddSchema(e.target.value)}
                                                placeholder={t('userManagement.schemaPlaceholder')}
                                                autoFocus
                                                spellCheck={false}
                                                className="w-36 px-2 py-1.5 bg-base border border-strong rounded-md text-xs text-primary placeholder:text-muted focus:border-focus focus:outline-none"
                                            />
                                        </>
                                    )}
                                    {(!hasSchemas || addScopeKind === 'schema') && (
                                        <>
                                            <span className="text-muted text-xs">.</span>
                                            <input
                                                autoCorrect="off"
                                                autoCapitalize="off"
                                                autoComplete="off"
                                                type="text"
                                                value={addTable}
                                                onChange={(e) => setAddTable(e.target.value)}
                                                placeholder={t('userManagement.tablePlaceholder')}
                                                spellCheck={false}
                                                className="w-44 px-2 py-1.5 bg-base border border-strong rounded-md text-xs text-primary placeholder:text-muted focus:border-focus focus:outline-none"
                                            />
                                        </>
                                    )}
                                    <button
                                        onClick={() => {
                                            if (hasSchemas && addScopeKind === 'schema') {
                                                if (!addSchema.trim()) return;
                                                setExtraScopes((prev) => [
                                                    ...prev,
                                                    {
                                                        database: null,
                                                        schema: addSchema.trim(),
                                                        table: addTable.trim() || null,
                                                    },
                                                ]);
                                                setAddSchema('');
                                                setAddTable('');
                                                setAddingScope(false);
                                                return;
                                            }
                                            if (!addDb.trim()) return;
                                            setExtraScopes((prev) => [
                                                ...prev,
                                                {
                                                    database: addDb.trim(),
                                                    schema: null,
                                                    table: hasSchemas
                                                        ? null
                                                        : addTable.trim() || null,
                                                },
                                            ]);
                                            setAddDb('');
                                            setAddTable('');
                                            setAddingScope(false);
                                        }}
                                        disabled={
                                            hasSchemas && addScopeKind === 'schema'
                                                ? !addSchema.trim()
                                                : !addDb.trim()
                                        }
                                        className="px-2.5 py-1.5 rounded-md bg-accent-primary hover:bg-accent-primary/90 disabled:opacity-50 text-inverse text-xs transition-colors"
                                    >
                                        {t('userManagement.add')}
                                    </button>
                                </div>
                            )}

                            {grantsLoading ? (
                                <Loader2 size={16} className="animate-spin text-muted" />
                            ) : grantsError ? (
                                <p className="text-xs text-accent-error break-words">
                                    {grantsError}
                                </p>
                            ) : (
                                scopeCards.map(({scope, original}) => (
                                    <ScopeCard
                                        key={`${scopeKey(scope)}|${original.join(',')}`}
                                        scope={scope}
                                        original={original}
                                        catalog={catalog}
                                        busy={busy}
                                        onApply={handleApplyScope}
                                    />
                                ))
                            )}
                        </section>

                        {/* Raw grants: complete server output, covers grants the editor
                cannot model (roles, column-level, proxy). */}
                        {!grantsLoading && !grantsError && grants.length > 0 && (
                            <section className="space-y-2">
                                <h3 className="text-xs font-semibold text-secondary uppercase tracking-wide">
                                    {t('userManagement.currentGrants')}
                                </h3>
                                <div className="rounded-lg border border-default bg-elevated overflow-x-auto">
                                    {grants.map((g, i) => (
                                        <pre
                                            key={i}
                                            className="px-3 py-1.5 text-[11px] text-secondary font-mono whitespace-pre border-b border-default/50 last:border-b-0"
                                        >
                                            {g}
                                        </pre>
                                    ))}
                                </div>
                            </section>
                        )}
                    </>
                )}

                <datalist id="user-mgmt-databases">
                    {selectedDatabases.map((db) => (
                        // Suggestions for a free-text input, not a select: a datalist only
                        // takes <option>, and the themed Select has no free-text mode.
                        // eslint-disable-next-line no-restricted-syntax
                        <option key={db} value={db} />
                    ))}
                </datalist>

                {actionError && (
                    <p className="text-xs text-accent-error break-words">{actionError}</p>
                )}
            </div>
        </div>
    );
}
