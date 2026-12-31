import {useState, useEffect, useCallback, useId, useRef} from 'react';
import {useTranslation} from 'react-i18next';
import {Plus, Edit2, Trash2, Check, Loader2, Zap, XCircle, Eye, EyeOff, X} from 'lucide-react';
import {
    loadSshConnections,
    saveSshConnection,
    updateSshConnection,
    deleteSshConnection,
    testSshConnection,
    validateSshConnection,
    getAvailableJumpHosts,
    formatJumpChainLabel,
    type SshConnection,
} from '@/utils/ssh';
import {toErrorMessage} from '@/utils/errors';
import {ConfirmModal} from '@/components/modals/ConfirmModal';
import {Select} from '@/components/ui/Select';
import clsx from 'clsx';
import {useTabularisClient} from '@/hooks/useTabularisClient';

const InputClass =
    'w-full px-3 pt-2 pb-1 bg-base border border-strong rounded-lg text-primary focus:border-focus focus:outline-none leading-tight';
const LabelClass = 'block text-xs uppercase font-bold text-muted';

interface SshInputProps {
    label: string;
    value: string | number | undefined;
    onChange: (value: string) => void;
    type?: string;
    placeholder?: string;
    error?: React.ReactNode;
    autoFocus?: boolean;
}

function SshInput({
    label,
    value,
    onChange,
    type = 'text',
    placeholder,
    error,
    autoFocus,
}: SshInputProps) {
    const {t} = useTranslation();
    const [showPassword, setShowPassword] = useState(false);
    const isPassword = type === 'password';

    return (
        <div className="flex flex-col">
            <label className={LabelClass}>{label}</label>
            <div className="relative group">
                <input
                    autoCorrect="off"
                    autoCapitalize="off"
                    autoComplete="off"
                    spellCheck={false}
                    type={isPassword ? (showPassword ? 'text' : 'password') : type}
                    value={value ?? ''}
                    onChange={(e) => onChange(e.target.value)}
                    className={clsx(InputClass, isPassword && 'pe-10')}
                    placeholder={placeholder}
                    autoFocus={autoFocus}
                />
                {isPassword && (
                    <button
                        type="button"
                        onClick={() => setShowPassword(!showPassword)}
                        className="absolute end-2 top-1/2 -translate-y-1/2 p-1 text-muted hover:text-primary transition-colors focus:outline-none"
                        tabIndex={-1}
                        aria-label={
                            showPassword ? t('common.hidePassword') : t('common.showPassword')
                        }
                    >
                        {showPassword ? <EyeOff size={14} /> : <Eye size={14} />}
                    </button>
                )}
            </div>
            {error}
        </div>
    );
}

interface SshConnectionsManagerProps {
    /**
     * Overlay class forwarded to the delete ConfirmModal, e.g. to stack it
     * above a parent modal. Defaults to the standard Modal overlay.
     */
    confirmOverlayClassName?: string;
}

/**
 * Self-contained list + editor for saved SSH connections. Rendered both by
 * SshConnectionsModal (connection-creation flow) and by the Settings SSH tab,
 * so all state and handlers live here — not in the hosts.
 */
export function SshConnectionsManager({confirmOverlayClassName}: SshConnectionsManagerProps) {
    const client = useTabularisClient();
    const {t} = useTranslation();
    const jumpHostSelectId = useId();
    const jumpHostHintId = useId();
    const testRequestIdRef = useRef(0);
    const [connections, setConnections] = useState<SshConnection[]>([]);
    const [editingId, setEditingId] = useState<string | null>(null);
    const [isCreating, setIsCreating] = useState(false);
    const [formData, setFormData] = useState<Partial<SshConnection>>({
        port: 22,
        auth_type: 'password',
        save_in_keychain: true,
    });
    const [testStatus, setTestStatus] = useState<'idle' | 'testing' | 'success' | 'error'>('idle');
    const [testMessage, setTestMessage] = useState('');
    const [testingConnectionId, setTestingConnectionId] = useState<string | null>(null);
    const [testResults, setTestResults] = useState<Record<string, 'success' | 'error'>>({});
    const [passwordDirty, setPasswordDirty] = useState(false);
    const [passphraseDirty, setPassphraseDirty] = useState(false);
    const [deleteTargetId, setDeleteTargetId] = useState<string | null>(null);
    const [deleteUsageCount, setDeleteUsageCount] = useState(0);

    const loadConnections = useCallback(async () => {
        const result = await loadSshConnections(client);
        setConnections(result);
    }, [client]);

    useEffect(() => {
        let cancelled = false;

        const fetchConnections = async () => {
            const result = await loadSshConnections(client);
            if (!cancelled) {
                setConnections(result);
            }
        };

        fetchConnections();

        return () => {
            cancelled = true;
        };
    }, [client]);

    const updateField = (field: keyof SshConnection, value: SshConnection[keyof SshConnection]) => {
        setFormData((prev) => ({...prev, [field]: value}));
        if (field === 'jump_host_id') {
            testRequestIdRef.current += 1;
            setTestStatus('idle');
            setTestMessage('');
        }
    };

    const resetForm = () => {
        testRequestIdRef.current += 1;
        setFormData({
            port: 22,
            auth_type: 'password',
            save_in_keychain: true,
        });
        setEditingId(null);
        setIsCreating(false);
        setTestStatus('idle');
        setTestMessage('');
        setPasswordDirty(false);
        setPassphraseDirty(false);
    };

    const handleTest = async () => {
        const requestId = ++testRequestIdRef.current;
        setTestStatus('testing');
        setTestMessage('');

        try {
            // If editing and password wasn't modified, don't send empty password
            // so backend will retrieve it from keychain
            const testData: Partial<SshConnection> = {...formData};

            // Ensure connection_id is set when editing
            if (editingId) {
                testData.id = editingId;
            }

            if (editingId && testData.auth_type === 'password') {
                if (!passwordDirty) {
                    // Don't send password - backend will use keychain
                    delete testData.password;
                } else if (!testData.password) {
                    // Password is dirty but empty/undefined - send empty string to force test with it
                    testData.password = '';
                }
            }

            if (editingId && testData.auth_type === 'ssh_key') {
                if (!passphraseDirty) {
                    // Don't send passphrase - backend will use keychain
                    delete testData.key_passphrase;
                } else if (!testData.key_passphrase) {
                    // Passphrase is dirty but empty/undefined - send empty string to force test with it
                    testData.key_passphrase = '';
                }
            }

            const result = await testSshConnection(testData, {}, client);
            if (testRequestIdRef.current !== requestId) return;
            setTestStatus('success');
            setTestMessage(result);
        } catch (error) {
            if (testRequestIdRef.current !== requestId) return;
            console.error('SSH test failed:', error);
            setTestStatus('error');
            setTestMessage(toErrorMessage(error));
        }
    };

    const handleSave = async () => {
        try {
            // Validate connection
            const validation = validateSshConnection(formData, {
                allowEmptyPassword: !!editingId && !passwordDirty && !formData.password?.trim(),
            });
            if (!validation.isValid) {
                setTestStatus('error');
                setTestMessage(
                    validation.code
                        ? t(`sshConnections.errors.${validation.code}`, {
                              defaultValue: validation.error,
                          })
                        : t('sshConnections.fillRequired'),
                );
                return;
            }

            const sshData: Partial<SshConnection> = {
                host: formData.host,
                port: formData.port || 22,
                user: formData.user,
                auth_type: formData.auth_type,
                password: formData.password,
                key_file: formData.key_file,
                key_passphrase: formData.key_passphrase,
                allow_passphrase_prompt: formData.allow_passphrase_prompt,
                save_in_keychain: formData.save_in_keychain,
                jump_host_id: formData.jump_host_id || undefined,
            };

            if (editingId) {
                // Apply same logic as handleTest: only delete password if not dirty
                if (sshData.auth_type === 'password') {
                    if (!passwordDirty) {
                        delete sshData.password;
                    } else if (!sshData.password) {
                        sshData.password = '';
                    }
                }
                if (sshData.auth_type === 'ssh_key') {
                    if (!passphraseDirty) {
                        delete sshData.key_passphrase;
                    } else if (!sshData.key_passphrase) {
                        sshData.key_passphrase = '';
                    }
                }
                await updateSshConnection(editingId, formData.name!, sshData, client);
            } else {
                await saveSshConnection(formData.name!, sshData, client);
            }

            await loadConnections();
            resetForm();
        } catch (error) {
            console.error('Failed to save SSH connection:', error);
            setTestStatus('error');
            setTestMessage(toErrorMessage(error) || t('sshConnections.failSave'));
        }
    };

    const handleEdit = (conn: SshConnection) => {
        testRequestIdRef.current += 1;
        setTestStatus('idle');
        setTestMessage('');
        // Determine auth_type for backward compatibility
        const auth_type =
            conn.auth_type ||
            (conn.key_file && conn.key_file.trim() !== '' ? 'ssh_key' : 'password');

        setFormData({
            ...conn,
            auth_type,
        });
        setPasswordDirty(false);
        setPassphraseDirty(false);
        setEditingId(conn.id);
        setIsCreating(true);
    };

    const requestDelete = async (id: string) => {
        setDeleteTargetId(id);
        setDeleteUsageCount(0);
        try {
            const saved = await client.call('get_connections', undefined);
            setDeleteUsageCount(saved.filter((c) => c.params.ssh_connection_id === id).length);
        } catch (error) {
            // Best-effort warning only — deletion is still confirmed by the user.
            console.error('Failed to count connections using SSH tunnel:', error);
        }
    };

    const handleDelete = async (id: string) => {
        setDeleteTargetId(null);
        try {
            await deleteSshConnection(id, client);
            await loadConnections();
        } catch (error) {
            console.error('Failed to delete SSH connection:', error);
            setTestStatus('error');
            setTestMessage(`${t('sshConnections.failDelete')}: ${toErrorMessage(error)}`);
        }
    };

    const handleQuickTest = async (conn: SshConnection) => {
        setTestingConnectionId(conn.id);

        try {
            await testSshConnection(conn, {}, client);
            // Test successful - show success feedback
            setTestResults((prev) => ({...prev, [conn.id]: 'success'}));

            // Clear the success indicator after 3 seconds
            setTimeout(() => {
                setTestResults((prev) => {
                    const updated = {...prev};
                    delete updated[conn.id];
                    return updated;
                });
            }, 3000);
        } catch (error) {
            console.error('SSH quick test failed:', error);

            // Show error feedback
            setTestResults((prev) => ({...prev, [conn.id]: 'error'}));
            setTestStatus('error');
            setTestMessage(`${t('sshConnections.testFailed')}: ${toErrorMessage(error)}`);

            // Clear the error indicator after 3 seconds
            setTimeout(() => {
                setTestResults((prev) => {
                    const updated = {...prev};
                    delete updated[conn.id];
                    return updated;
                });
            }, 3000);
        } finally {
            setTestingConnectionId(null);
        }
    };

    const availableJumpHosts = getAvailableJumpHosts(connections, editingId);
    const selectedJumpHostId = formData.jump_host_id?.trim() || '';
    const selectedJumpHostMissing =
        selectedJumpHostId !== '' &&
        !availableJumpHosts.some((conn) => conn.id === selectedJumpHostId);
    const staleJumpHost = selectedJumpHostMissing
        ? connections.find((conn) => conn.id === selectedJumpHostId)
        : undefined;
    const jumpHostOptions = [
        '',
        ...(selectedJumpHostMissing ? [selectedJumpHostId] : []),
        ...availableJumpHosts.map((conn) => conn.id),
    ];
    const jumpHostLabels: Record<string, string> = {
        '': t('sshConnections.jumpHostNone'),
        ...(selectedJumpHostMissing
            ? {
                  [selectedJumpHostId]: staleJumpHost
                      ? `${staleJumpHost.name} (${t('sshConnections.jumpHostUnavailable')})`
                      : t('sshConnections.jumpHostUnavailable'),
              }
            : {}),
        ...Object.fromEntries(
            availableJumpHosts.map((conn) => [
                conn.id,
                `${conn.name} (${conn.user}@${conn.host}:${conn.port})`,
            ]),
        ),
    };

    return (
        <>
            {!isCreating ? (
                <>
                    <div className="mb-4">
                        <button
                            onClick={() => {
                                setTestStatus('idle');
                                setTestMessage('');
                                setIsCreating(true);
                            }}
                            className="flex items-center gap-2 px-4 py-2 bg-accent-primary hover:bg-accent-primary/90 text-inverse rounded-lg text-sm font-medium transition-colors"
                        >
                            <Plus size={16} />
                            {t('sshConnections.createNew')}
                        </button>
                    </div>

                    {testStatus === 'error' && testMessage && (
                        <div className="mb-4 p-3 rounded-lg flex items-start gap-2 text-sm border bg-accent-error/10 text-accent-error border-accent-error/25">
                            <X size={16} className="mt-0.5 shrink-0" />
                            <span>{testMessage}</span>
                        </div>
                    )}

                    <div className="space-y-2">
                        {connections.length === 0 ? (
                            <div className="text-center py-8 text-sm text-muted">
                                {t('sshConnections.noConnections')}
                            </div>
                        ) : (
                            connections.map((conn) => {
                                const jumpChain = formatJumpChainLabel(conn, connections);
                                const dependentNames = connections
                                    .filter((c) => c.id !== conn.id && c.jump_host_id === conn.id)
                                    .map((c) => c.name);
                                const deleteBlocked = dependentNames.length > 0;
                                const deleteLabel = deleteBlocked
                                    ? t('sshConnections.deleteBlockedByJumpHost', {
                                          names: dependentNames.join(', '),
                                      })
                                    : t('sshConnections.delete');
                                return (
                                    <div
                                        key={conn.id}
                                        className="flex items-center justify-between p-3 bg-elevated border border-default rounded-lg hover:border-accent-primary/60 transition-colors"
                                    >
                                        <div className="min-w-0">
                                            <div className="text-sm font-semibold text-primary truncate">
                                                {conn.name}
                                            </div>
                                            <div className="text-xs text-muted">
                                                {conn.user}@{conn.host}:{conn.port}
                                            </div>
                                            {jumpChain && (
                                                <div className="text-xs text-accent mt-1 truncate">
                                                    {t('sshConnections.viaJumpHost', {
                                                        chain: jumpChain,
                                                    })}
                                                </div>
                                            )}
                                            {conn.key_file && (
                                                <div className="text-xs text-muted mt-1 truncate">
                                                    {t('sshConnections.keyFile')}:{' '}
                                                    <bdi>{conn.key_file}</bdi>
                                                </div>
                                            )}
                                        </div>
                                        <div className="flex gap-1 shrink-0">
                                            <button
                                                onClick={() => handleQuickTest(conn)}
                                                disabled={testingConnectionId === conn.id}
                                                className={`p-2 rounded-lg transition-colors disabled:opacity-50 ${
                                                    testResults[conn.id] === 'success'
                                                        ? 'text-accent-success bg-accent-success/20'
                                                        : testResults[conn.id] === 'error'
                                                          ? 'text-accent-error bg-accent-error/20'
                                                          : 'text-accent-success hover:bg-accent-success/10'
                                                }`}
                                                title={t('sshConnections.quickTest')}
                                            >
                                                {testingConnectionId === conn.id ? (
                                                    <Loader2 size={16} className="animate-spin" />
                                                ) : testResults[conn.id] === 'success' ? (
                                                    <Check size={16} />
                                                ) : testResults[conn.id] === 'error' ? (
                                                    <XCircle size={16} />
                                                ) : (
                                                    <Zap size={16} />
                                                )}
                                            </button>
                                            <button
                                                onClick={() => handleEdit(conn)}
                                                className="p-2 text-accent hover:bg-accent-primary/10 rounded-lg transition-colors"
                                                title={t('sshConnections.edit')}
                                            >
                                                <Edit2 size={16} />
                                            </button>
                                            <button
                                                type="button"
                                                onClick={() => {
                                                    if (deleteBlocked) {
                                                        setTestStatus('error');
                                                        setTestMessage(deleteLabel);
                                                        return;
                                                    }
                                                    requestDelete(conn.id);
                                                }}
                                                aria-disabled={deleteBlocked || undefined}
                                                aria-label={deleteLabel}
                                                className={clsx(
                                                    'p-2 text-accent-error rounded-lg transition-colors',
                                                    deleteBlocked
                                                        ? 'opacity-40 cursor-not-allowed'
                                                        : 'hover:bg-accent-error/10',
                                                )}
                                                title={deleteLabel}
                                            >
                                                <Trash2 size={16} />
                                            </button>
                                        </div>
                                    </div>
                                );
                            })
                        )}
                    </div>
                </>
            ) : (
                <div className="space-y-4">
                    <SshInput
                        label={t('sshConnections.name')}
                        value={formData.name}
                        onChange={(val) => updateField('name', val)}
                        placeholder={t('sshConnections.namePlaceholder')}
                        autoFocus
                    />

                    <div className="grid grid-cols-2 gap-4">
                        <SshInput
                            label={t('newConnection.sshHost')}
                            value={formData.host}
                            onChange={(val) => updateField('host', val)}
                            placeholder="example.com"
                        />
                        <SshInput
                            label={t('newConnection.sshPort')}
                            value={formData.port}
                            onChange={(val) => updateField('port', parseInt(val) || 22)}
                            type="number"
                            placeholder="22"
                        />
                    </div>

                    <SshInput
                        label={t('newConnection.sshUser')}
                        value={formData.user}
                        onChange={(val) => updateField('user', val)}
                        placeholder="username"
                    />

                    <div className="flex flex-col">
                        <label htmlFor={jumpHostSelectId} className={LabelClass}>
                            {t('sshConnections.jumpHost')}
                        </label>
                        <Select
                            id={jumpHostSelectId}
                            ariaDescribedBy={jumpHostHintId}
                            value={selectedJumpHostId}
                            options={jumpHostOptions}
                            labels={jumpHostLabels}
                            onChange={(val) => updateField('jump_host_id', val || undefined)}
                            searchable={false}
                        />
                        <span id={jumpHostHintId} className="text-xs text-muted mt-1">
                            {t('sshConnections.jumpHostHint')}
                        </span>
                    </div>

                    <div className="flex flex-col">
                        <label className={LabelClass}>{t('sshConnections.authType')}</label>
                        <Select
                            value={formData.auth_type || 'password'}
                            options={['password', 'ssh_key']}
                            labels={{
                                password: t('sshConnections.authTypePassword'),
                                ssh_key: t('sshConnections.authTypeSshKey'),
                            }}
                            onChange={(val) =>
                                updateField('auth_type', val as 'password' | 'ssh_key')
                            }
                            searchable={false}
                        />
                    </div>

                    {formData.auth_type === 'password' && (
                        <div className="flex flex-col">
                            <SshInput
                                label={t('newConnection.sshPassword')}
                                value={formData.password}
                                onChange={(val) => {
                                    setPasswordDirty(true);
                                    updateField('password', val);
                                }}
                                type="password"
                                placeholder={
                                    editingId && !passwordDirty && !formData.password
                                        ? '<hidden>'
                                        : t('newConnection.sshPasswordPlaceholder')
                                }
                            />
                            {editingId && !passwordDirty && formData.save_in_keychain && (
                                <span className="text-xs text-muted mt-1">
                                    {t('sshConnections.savedInKeychain')}
                                </span>
                            )}
                        </div>
                    )}

                    {formData.auth_type === 'ssh_key' && (
                        <>
                            <div className="flex flex-col">
                                <SshInput
                                    label={t('newConnection.sshKeyFile')}
                                    value={formData.key_file}
                                    onChange={(val) => updateField('key_file', val)}
                                    placeholder={t('newConnection.sshKeyFilePlaceholder')}
                                />
                                <span className="text-xs text-muted mt-1">
                                    {t('newConnection.sshKeyFileVarsHint')}
                                </span>
                            </div>

                            <div className="flex flex-col">
                                <SshInput
                                    label={t('newConnection.sshKeyPassphrase')}
                                    value={formData.key_passphrase}
                                    onChange={(val) => {
                                        setPassphraseDirty(true);
                                        updateField('key_passphrase', val);
                                    }}
                                    type="password"
                                    placeholder={
                                        editingId && !passphraseDirty && !formData.key_passphrase
                                            ? '<hidden>'
                                            : t('newConnection.sshKeyPassphrasePlaceholder')
                                    }
                                />
                                {editingId && !passphraseDirty && formData.save_in_keychain && (
                                    <span className="text-xs text-muted mt-1">
                                        {t('sshConnections.savedInKeychain')}
                                    </span>
                                )}
                            </div>
                        </>
                    )}

                    <div className="flex items-center gap-2">
                        <input
                            type="checkbox"
                            id="ssh-keychain-toggle"
                            checked={!!formData.save_in_keychain}
                            aria-describedby={
                                formData.save_in_keychain
                                    ? undefined
                                    : 'ssh-secrets-plaintext-warning'
                            }
                            onChange={(e) => {
                                setPasswordDirty(true);
                                setPassphraseDirty(true);
                                updateField('save_in_keychain', e.target.checked);
                                // If password/passphrase is undefined/empty, set to empty string so it gets sent
                                if (formData.auth_type === 'password' && !formData.password) {
                                    updateField('password', '');
                                }
                                if (formData.auth_type === 'ssh_key' && !formData.key_passphrase) {
                                    updateField('key_passphrase', '');
                                }
                            }}
                            className="accent-accent-primary w-4 h-4 rounded cursor-pointer"
                        />
                        <label
                            htmlFor="ssh-keychain-toggle"
                            className="text-sm font-medium text-secondary cursor-pointer select-none"
                        >
                            {t('newConnection.saveKeychain')}
                        </label>
                    </div>
                    {!formData.save_in_keychain && (
                        <p
                            id="ssh-secrets-plaintext-warning"
                            className="text-xs text-accent-warning"
                        >
                            {t('newConnection.secretsStoredInPlainText')}
                        </p>
                    )}

                    <div className="flex items-center gap-2">
                        <input
                            type="checkbox"
                            id="ssh-prompt-toggle"
                            checked={!!formData.allow_passphrase_prompt}
                            onChange={(e) => {
                                updateField('allow_passphrase_prompt', e.target.checked);
                            }}
                            className="accent-accent-primary w-4 h-4 rounded cursor-pointer"
                        />
                        <label
                            htmlFor="ssh-prompt-toggle"
                            className="text-sm font-medium text-secondary cursor-pointer select-none"
                        >
                            {t('newConnection.allowSshPrompt')}
                        </label>
                    </div>

                    {/* Test Button and Status */}
                    <div className="pt-4 border-t border-strong">
                        <button
                            onClick={handleTest}
                            disabled={testStatus === 'testing'}
                            className="w-full px-4 py-2 border border-strong rounded-lg hover:bg-elevated transition-colors text-secondary text-sm font-medium flex items-center justify-center gap-2 disabled:opacity-50"
                        >
                            {testStatus === 'testing' && (
                                <Loader2 size={16} className="animate-spin" />
                            )}
                            {t('newConnection.testConnection')}
                        </button>

                        {testMessage && (
                            <div
                                className={`mt-3 p-3 rounded-lg flex items-start gap-2 text-sm border ${
                                    testStatus === 'success'
                                        ? 'bg-accent-success/10 text-accent-success border-accent-success/25'
                                        : 'bg-accent-error/10 text-accent-error border-accent-error/25'
                                }`}
                            >
                                {testStatus === 'success' ? (
                                    <Check size={16} className="mt-0.5" />
                                ) : (
                                    <X size={16} className="mt-0.5" />
                                )}
                                <span>{testMessage}</span>
                            </div>
                        )}
                    </div>

                    <div className="flex gap-3 pt-4">
                        <button
                            onClick={resetForm}
                            className="flex-1 px-4 py-2 border border-strong rounded-lg hover:bg-elevated transition-colors text-secondary text-sm font-medium"
                        >
                            {t('sshConnections.cancel')}
                        </button>
                        <button
                            onClick={handleSave}
                            className="flex-1 px-4 py-2 bg-accent-primary hover:bg-accent-primary/90 text-inverse rounded-lg text-sm font-medium transition-colors flex items-center justify-center gap-2"
                        >
                            <Check size={16} />
                            {editingId ? t('sshConnections.update') : t('sshConnections.save')}
                        </button>
                    </div>
                </div>
            )}

            <ConfirmModal
                isOpen={deleteTargetId !== null}
                onClose={() => setDeleteTargetId(null)}
                title={t('sshConnections.delete')}
                message={
                    deleteUsageCount > 0
                        ? `${t('sshConnections.confirmDelete')} ${t('sshConnections.deleteInUse', {count: deleteUsageCount})}`
                        : t('sshConnections.confirmDelete')
                }
                onConfirm={() => deleteTargetId && handleDelete(deleteTargetId)}
                overlayClassName={confirmOverlayClassName}
            />
        </>
    );
}
