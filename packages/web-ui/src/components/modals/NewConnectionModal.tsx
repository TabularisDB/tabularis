import {useState, useEffect, useLayoutEffect, useMemo, useCallback, useRef, useId} from 'react';
import {useTranslation} from 'react-i18next';
import {
    X,
    Check,
    AlertCircle,
    CircleHelp,
    ArrowLeft,
    Loader2,
    Database,
    Settings,
    XCircle,
    FolderOpen,
    MemoryStick,
    CheckSquare,
    Square,
    Plug,
    Eye,
    EyeOff,
    ShieldCheck,
    ChevronLeft,
    ChevronRight,
    ChevronDown,
    Search,
    Plus,
} from 'lucide-react';
import type {ConnectionAppearance} from '@/contexts/DatabaseContext';
import {AppearanceSection} from './NewConnectionModal/AppearanceSection';
import {MaskingOverridesEditor} from '@/components/settings/MaskingOverridesEditor';
import {ProxyOverrideEditor} from '@/components/settings/ProxyFields';
import {
    defaultProxyOverride,
    normalizeProxyOverride,
    proxyKeychainConnection,
    type ProxyOverride,
} from '@/types/proxy';
import {TagSelector} from './NewConnectionModal/TagSelector';
import {EnvironmentSelect} from './NewConnectionModal/EnvironmentSelect';
import {McpApprovalSelect} from './NewConnectionModal/McpApprovalSelect';
import {TransactionModeSelect} from './NewConnectionModal/TransactionModeSelect';
import {UpdateTooltip} from '@/components/ui/UpdateTooltip';
import type {McpApprovalMode} from '@/types/ai';
import {usePlatformCapabilities} from '@/hooks/usePlatformCapabilities';
import {useLocalAdminAccess} from '@/hooks/useLocalAdminAccess';
import {choosePlatformSavePath, choosePlatformServerPath} from '@/platform/dialogs';
import clsx from 'clsx';
import {SshConnectionsModal} from './SshConnectionsModal';
import {K8sConnectionsModal} from './K8sConnectionsModal';
import {CredentialProfilesModal} from './CredentialProfilesModal';
import {CredentialProfileConnectionFields} from './CredentialProfileConnectionFields';
import {Select} from '@/components/ui/Select';
import {SlotAnchor} from '@/components/ui/SlotAnchor';
import type {PluginSecretFieldState} from '@/types/pluginSlots';
import {useAlert} from '@/hooks/useAlert';
import {useDrivers} from '@/hooks/useDrivers';
import {useSettings} from '@/hooks/useSettings';
import {usePluginSlotRegistry} from '@/hooks/usePluginSlotRegistry';
import {Modal} from '@/components/ui/Modal';
import {SqlEditorWrapper} from '@/components/ui/SqlEditorWrapper';
import {
    loadSshConnections,
    testSshConnection,
    listDockerContainers,
    formatJumpChainLabel,
    sshProfileRequest,
    type DockerContainerInfo,
    type SshConnection,
} from '@/utils/ssh';
import {
    loadK8sConnections,
    getK8sContexts,
    getK8sNamespaces,
    getK8sResources,
    getK8sResourcePorts,
    type K8sCommandOptions,
    type K8sConnection,
} from '@/utils/k8s';
import type {K8sSshMode, K8sSshRoute} from '@/api/contract';
import {isK8sResourceType, K8S_RESOURCE_TYPES} from '@/utils/k8sResourceTypes';
import {resolveSsmDocument, testSsmConnection} from '@/utils/ssm';
import {useK8sPathOverrides} from '@/hooks/useK8sPathOverrides';
import {useLatestAsync} from '@/hooks/useLatestAsync';
import {K8sAdvancedSettings} from '@/components/ui/K8sAdvancedSettings';
import {DefaultDatabaseSelect} from './NewConnectionModal/DefaultDatabaseSelect';
import {
    isMultiDatabaseCapable,
    isSchemaBasedMultiDbCapable,
    hasDefaultDatabaseInput,
    hasOptedIntoDatabaseSelection,
} from '@/utils/database';
import {
    parseConnectTimeoutSecs,
    parseQueryTimeoutSecs,
    hasUnixSockets,
    isSocketEligible,
    unixSocketPathIssue,
    updateExtraField,
    withoutBlankSslMode,
} from '@/utils/connections';
import {normalizeLocalDatabasePath, sanitizeLocalFilePath} from '@/utils/fsPath';
import {
    IN_MEMORY_DATABASE,
    isLocalDriver,
    supportsInMemoryDatabase,
    supportsQueryTimeout,
} from '@/utils/driverCapabilities';
import {toErrorMessage} from '@/utils/errors';
import {effectiveConnectionCapabilities, supportsReadOnlyQueries} from '@/utils/connectionPolicy';
import {manualCommitSupport, type TransactionMode} from '@/utils/transactionMode';
import {classifyConnectionError, type ClassifiedConnectionError} from '@/utils/connectionErrors';
import {ConnectionDiagnosticsModal} from './connection/ConnectionDiagnosticsModal';
import {testStepLabelKey, type ConnectionTestLogEntry} from '@/utils/connectionTest';
import {fetchConnectionWithCredentials} from '@/utils/credentials';
import {
    createCredentialProfile,
    deleteCredentialProfile,
    loadCredentialProfiles,
    validateCredentialProfileForm,
    type CredentialProfile,
} from '@/utils/credentialProfiles';
import {
    isCredentialProfileLinked,
    shouldLockUsernameToProfile,
    applySaveAsPersistenceErrorToRollbackState,
    shouldRollbackSaveAsCredentialProfile,
    shouldShowDatabasePasswordField,
    stripInlineSecretsForCredentialProfile,
    type SaveAsCredentialProfileRollbackState,
} from '@/utils/connectionCredentialProfile';
import {getDriverIcon, getDriverColorStyle, isUrlIcon} from '@/utils/driverUI';
import {
    parseConnectionString,
    toConnectionParams,
    uriPassthroughEnabled,
} from '@/utils/connectionStringParser';
import {
    shouldShowUnverifiedSslHint,
    suggestedVerifyingSslMode,
    type SslModeFamily,
} from '@/utils/sslMode';
import {useConnectionCatalogue} from '@/hooks/useConnectionCatalogue';
import {ConnectionCatalogue} from './connection/ConnectionCatalogue';
import {DriverVersionPicker} from './connection/DriverVersionPicker';
import {InstallGate} from './connection/InstallGate';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import {PLUGIN_INSTALL_DEADLINE_MS} from '@/api/pluginLifecycle';
import {withEnabledExternalDriver} from '@/utils/plugins';
import {
    resolveEngineSelection,
    type EngineGroup,
    type CatalogueDriver,
} from '@/utils/connectionCatalogue';

// Accent colors per data paradigm, used for driver chips in the configure header.
const PARADIGM_ACCENT: Record<string, string> = {
    sql: '#3b82f6',
    relational: '#3b82f6',
    nosql: '#10b981',
    document: '#10b981',
    'key-value': '#14b8a6',
    vector: '#a855f7',
    graph: '#f59e0b',
    timeseries: '#ec4899',
    search: '#6366f1',
};

const paradigmAccent = (p: string): string => PARADIGM_ACCENT[p] ?? '#64748b';

interface ConnectionParams {
    driver: string;
    read_only?: boolean;
    transaction_mode?: TransactionMode;
    mcp_approval_mode?: McpApprovalMode | null;
    mcp_skip_read_only_transaction?: boolean;
    host?: string;
    port?: number;
    username?: string;
    password?: string;
    /** Raw driver-specific connection URI, stored in the OS keychain, never in connections.json. */
    connection_uri?: string;
    /** True when the URI can be restored from the OS keychain. */
    connection_uri_in_keychain?: boolean;
    database: string | string[];
    /** Database typed on the Databases tab of a flat multi-database plugin
     * (`hasDefaultDatabaseInput`), sent while no database is selected. */
    default_database?: string;
    ssl_mode?: string;
    ssl_ca?: string;
    ssl_cert?: string;
    ssl_key?: string;
    // MySQL/MariaDB: mysql_clear_password (cleartext) auth plugin (TLS required)
    enable_cleartext_plugin?: boolean;
    // MySQL: force PIPES_AS_CONCAT / NO_ENGINE_SUBSTITUTION sql_mode on connect.
    // Defaults to true; disable for Vitess/PlanetScale which reject altering sql_mode.
    pipes_as_concat?: boolean;
    // When true, the password field is an RDS auth token (mysql only).
    use_iam_auth?: boolean;
    iam_auto_generate_token?: boolean;
    iam_aws_profile?: string;
    iam_aws_region?: string;
    iam_prompt_mfa?: boolean;
    credential_profile_id?: string;
    // SSH
    ssh_enabled?: boolean;
    ssh_connection_id?: string;
    // Legacy SSH fields (for backward compatibility)
    ssh_host?: string;
    ssh_port?: number;
    ssh_user?: string;
    ssh_password?: string;
    ssh_key_file?: string;
    ssh_key_passphrase?: string;
    ssh_allow_passphrase_prompt?: boolean;
    // Docker container on the SSH host to forward to instead of host:port;
    // `port` is then the port inside the container
    docker_container?: string;
    docker_compose_project?: string;
    docker_compose_service?: string;
    docker_network?: string;
    docker_relay?: 'exec' | 'run';
    // Unix socket at the connection's destination, replacing host:port:
    // dialed locally without a tunnel, by the SSH server with SSH enabled
    unix_socket_path?: string;
    save_in_keychain?: boolean;
    // K8s
    k8s_enabled?: boolean;
    k8s_connection_id?: string;
    k8s_context?: string;
    k8s_namespace?: string;
    k8s_resource_type?: string;
    k8s_resource_name?: string;
    k8s_port?: number;
    k8s_kubectl_path?: string;
    k8s_kubeconfig_path?: string;
    k8s_ssh_mode?: K8sSshMode;
    // AWS SSM - forwards to host/port through the managed node
    ssm_enabled?: boolean;
    ssm_target?: string;
    ssm_profile?: string;
    ssm_region?: string;
    // SQL run on every new connection (e.g. SET / set_config)
    startup_script?: string;
    /** Connection pooler mode for PgBouncer / transaction-mode poolers. */
    pooler_mode?: string;
    /** Seconds to wait for a new connection; unset keeps the driver default. */
    connect_timeout_secs?: number;
    /** Seconds a statement may run before it is cancelled on the server; unset or 0 means no limit. */
    query_timeout_secs?: number;
    // Opaque plugin-specific connection fields, forwarded verbatim to the
    // driver/plugin and persisted as-is in connections.json.
    extra?: Record<string, string>;
    /** Optional proxy override (inherit / custom / disabled). */
    proxy?: ProxyOverride;
}

interface SavedConnection {
    id: string;
    name: string;
    params: ConnectionParams;
    plugin_secret_keys?: string[];
    detect_json_in_text_columns?: boolean;
    appearance?: ConnectionAppearance;
    tag_ids?: string[];
    environment?: 'development' | 'staging' | 'production';
}

interface NewConnectionModalProps {
    isOpen: boolean;
    onClose: () => void;
    onSave?: () => void;
    initialConnection?: SavedConnection | null;
    promptForPassword?: boolean;
}

interface K8sDiscoveryErrors {
    contexts: string | null;
    namespaces: string | null;
    resources: string | null;
}

type K8sDiscoverySource = keyof K8sDiscoveryErrors;

type InlineK8sPathCheck =
    {allowed: true; options?: K8sCommandOptions} | {allowed: false; reason: 'invalid' | 'applied'};

function hasK8sCommandOverrides(options: K8sCommandOptions): boolean {
    return (
        options.kubectl_path !== undefined ||
        options.kubeconfig_path !== undefined ||
        options.ssh !== undefined
    );
}

const FieldInput = ({
    label,
    value,
    onChange,
    type = 'text',
    placeholder,
    autoFocus,
    className,
    readOnly,
    inputId,
}: {
    label: string;
    value: string | number | undefined;
    onChange: (v: string) => void;
    type?: string;
    placeholder?: string;
    autoFocus?: boolean;
    className?: string;
    readOnly?: boolean;
    inputId?: string;
}) => {
    const {t} = useTranslation();
    const generatedId = useId();
    const fieldId = inputId ?? generatedId;
    const [showPassword, setShowPassword] = useState(false);
    const isPassword = type === 'password';

    return (
        <div className={clsx('flex flex-col gap-1', className)}>
            <label
                className="text-[10px] uppercase font-semibold tracking-wider text-muted"
                htmlFor={fieldId}
            >
                {label}
            </label>
            <div className="relative group">
                <input
                    id={fieldId}
                    type={isPassword ? (showPassword ? 'text' : 'password') : type}
                    value={value ?? ''}
                    onChange={(e) => onChange(e.target.value)}
                    placeholder={placeholder}
                    autoFocus={autoFocus}
                    readOnly={readOnly}
                    aria-readonly={readOnly ? true : undefined}
                    autoCorrect="off"
                    autoCapitalize="off"
                    autoComplete="off"
                    spellCheck={false}
                    className={clsx(
                        'w-full px-3 py-2 bg-base border border-strong rounded-md text-sm text-primary placeholder:text-muted placeholder:italic focus:border-focus focus:outline-none transition-colors',
                        isPassword && 'pr-10',
                    )}
                />
                {isPassword && (
                    <button
                        type="button"
                        onClick={() => setShowPassword(!showPassword)}
                        className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-muted hover:text-primary transition-colors focus:outline-none"
                        tabIndex={-1}
                        aria-label={
                            showPassword ? t('common.hidePassword') : t('common.showPassword')
                        }
                    >
                        {showPassword ? <EyeOff size={14} /> : <Eye size={14} />}
                    </button>
                )}
            </div>
        </div>
    );
};

export const NewConnectionModal = ({
    isOpen,
    onClose,
    onSave,
    initialConnection,
    promptForPassword = false,
}: NewConnectionModalProps) => {
    const client = useTabularisClient();
    const platform = usePlatformCapabilities();
    const localAdmin = useLocalAdminAccess();
    const open = (options: Parameters<typeof choosePlatformServerPath>[1]) =>
        choosePlatformServerPath(platform, options);
    const save = (options: Parameters<typeof choosePlatformSavePath>[1]) =>
        choosePlatformSavePath(platform, options);
    const {t} = useTranslation();
    const {showAlert} = useAlert();
    const mcpReadOnlyTransactionWarningId = useId();
    const sslModeSelectId = useId();
    const dockerSectionId = useId();
    const sslModeHintId = useId();
    const defaultDatabaseInputId = useId();
    const defaultDatabaseHintId = useId();
    const dialogTitleId = useId();
    const {drivers, allDrivers, refresh: refreshDrivers} = useDrivers();
    const {settings, updateSetting} = useSettings();
    const {invalidate: invalidateK8sAsync, run: runK8sAsync} = useLatestAsync();
    const {run: runSsmAsync} = useLatestAsync();

    // ── wizard step ──
    const isEditing = Boolean(initialConnection);
    const [step, setStep] = useState<'catalogue' | 'form'>(isEditing ? 'form' : 'catalogue');
    const [pendingGroup, setPendingGroup] = useState<EngineGroup | null>(null);
    const catalogue = useConnectionCatalogue();

    // ── form state ──
    const [driver, setDriver] = useState<string>('mysql');
    const activeDriver =
        drivers.find((d) => d.id === driver) ??
        allDrivers.find((d) => d.id === driver) ??
        drivers[0];
    // The declaration owns the form even if its bundle has not loaded or failed.
    const hasPluginSetup =
        activeDriver?.is_builtin !== true &&
        activeDriver?.ui_extensions?.some(
            (entry) =>
                entry.slot === 'connection-modal.setup' &&
                (!entry.driver || entry.driver === driver),
        ) === true;
    const isNewPluginSetup = hasPluginSetup && !isEditing;
    const isLocalPathDriver = isLocalDriver(activeDriver?.capabilities);
    // Capability-driven, not driver-id-driven: a driver whose manifest EXPLICITLY
    // declares the postgres SQL dialect (builtin "postgres" or a plugin like
    // "postgresql") gets Postgres-style SSL mode options. Deliberately requires
    // an explicit declaration rather than falling back to the schema's default
    // (unlike identifier quoting / statement splitting elsewhere) — most shipped
    // plugins omit `sql_dialect` entirely, and defaulting them into the
    // Postgres SSL branch would silently change behavior for drivers unrelated
    // to this fix (e.g. the Oracle plugin, which sets supports_ssl but declares
    // no dialect).
    const isPostgresDialect = activeDriver?.capabilities?.sql_dialect === 'postgres';
    const isMysqlDialect = activeDriver?.capabilities?.sql_dialect === 'mysql';
    const showsQueryTimeout = supportsQueryTimeout(activeDriver?.capabilities);

    // ── driver install state ──
    const [installStatus, setInstallStatus] = useState<'idle' | 'installing' | 'error'>('idle');
    const [installError, setInstallError] = useState<string | undefined>();

    const installDriver = async (slug: string, version: string): Promise<boolean> => {
        setInstallStatus('installing');
        setInstallError(undefined);
        try {
            await client.call(
                'install_plugin',
                {pluginId: slug, version},
                {deadlineMs: PLUGIN_INSTALL_DEADLINE_MS},
            );
            // install_plugin hot-registers the driver, but the connection modal only
            // surfaces external drivers that are in `activeExternalDrivers`. Installing
            // from the catalogue is an explicit opt-in, so activate it — otherwise the
            // freshly-installed driver is filtered out and selection falls back to a
            // built-in (mysql).
            await updateSetting(
                'activeExternalDrivers',
                withEnabledExternalDriver(settings.activeExternalDrivers, allDrivers, slug),
            );
            catalogue.refresh();
            refreshDrivers();
            setInstallStatus('idle');
            return true;
        } catch (e) {
            setInstallStatus('error');
            setInstallError(
                typeof e === 'string' ? e : e instanceof Error ? e.message : JSON.stringify(e),
            );
            return false;
        }
    };

    const activeCatalogueDriver =
        catalogue.groups.flatMap((g) => g.drivers).find((d) => d.slug === driver) ?? null;
    const activeDriverNotInstalled =
        activeCatalogueDriver != null && !activeCatalogueDriver.installed;

    // Accent + glyph for the active driver, preferring the registry's icon URL
    // (the real plugin logo) and falling back to the built-in driver glyph.
    const driverAccent =
        activeCatalogueDriver?.color ||
        paradigmAccent(activeCatalogueDriver?.paradigms?.[0] ?? '') ||
        '#64748b';
    const renderDriverGlyph = (size: number) => {
        const icon = activeCatalogueDriver?.icon ?? activeDriver?.icon ?? '';
        if (isUrlIcon(icon)) {
            return (
                <img
                    src={icon}
                    alt=""
                    className="h-full w-full rounded-[inherit] object-contain p-1.5"
                />
            );
        }
        return getDriverIcon(activeDriver, size);
    };
    const [name, setName] = useState('');
    const [formData, setFormData] = useState<Partial<ConnectionParams>>({
        host: 'localhost',
        port: 3306,
        username: '',
        database: '',
        ssl_mode: '',
        ssh_enabled: false,
        ssh_port: 22,
        k8s_enabled: false,
        // New connections store secrets in the keychain. An edit starts from the
        // saved flag so a slow credential load cannot flip an existing connection.
        save_in_keychain: initialConnection
            ? (initialConnection.params.save_in_keychain ?? false)
            : true,
    });
    const [selectedDatabasesState, setSelectedDatabasesState] = useState<string[]>([]);
    // Multi-db drivers: true = no explicit selection, every database on the
    // server is loaded automatically at connect (persisted as an empty
    // database param). Default for new connections.
    const [loadAllDatabases, setLoadAllDatabases] = useState(true);
    // Whether the user has explicitly opted a schema-based driver (PostgreSQL)
    // into multi-database browsing. Starts false for new connections so the
    // Database field shows and the Databases tab is hidden by default — a new
    // PG connection stays single-database unless the user checks the opt-in.
    // Set from the saved connection's opt-in signal on edit load. Flat multi-db
    // drivers (MySQL) ignore this — they have no single-database mode.
    const [optedIntoSchemaMultiDb, setOptedIntoSchemaMultiDb] = useState(false);
    const [dbSearchQuery, setDbSearchQuery] = useState('');
    const [detectJsonInTextColumns, setDetectJsonInTextColumns] = useState(false);
    const [passwordDirty, setPasswordDirty] = useState(false);
    const [sshPasswordDirty, setSshPasswordDirty] = useState(false);
    const [pluginSecretChanges, setPluginSecretChanges] = useState<Record<string, string | null>>(
        {},
    );
    const [connectionString, setConnectionString] = useState('');
    const [connectionStringError, setConnectionStringError] = useState<string | null>(null);

    // ── tab ──
    const [activeTab, setActiveTab] = useState<
        'general' | 'databases' | 'ssl' | 'advanced' | 'appearance' | 'privacy'
    >('general');

    // ── Tab bar horizontal scroll affordance ──
    const tabBarRef = useRef<HTMLDivElement>(null);
    const [tabFade, setTabFade] = useState<{left: boolean; right: boolean}>({
        left: false,
        right: false,
    });

    const updateTabFade = useCallback(() => {
        const el = tabBarRef.current;
        if (!el) return;
        const {scrollLeft, scrollWidth, clientWidth} = el;
        setTabFade({
            left: scrollLeft > 1,
            right: scrollLeft + clientWidth < scrollWidth - 1,
        });
    }, []);

    // Recompute fades when the visible tab set changes and keep the active tab
    // scrolled into view; also follow window resizes.
    useLayoutEffect(() => {
        updateTabFade();
        const el = tabBarRef.current;
        const activeEl = el?.querySelector<HTMLElement>('[data-active="true"]');
        if (el && activeEl) {
            const left = activeEl.offsetLeft;
            const right = left + activeEl.offsetWidth;
            if (left < el.scrollLeft) {
                el.scrollTo({left: left - 20, behavior: 'smooth'});
            } else if (right > el.scrollLeft + el.clientWidth) {
                el.scrollTo({left: right - el.clientWidth + 20, behavior: 'smooth'});
            }
        }
        window.addEventListener('resize', updateTabFade);
        return () => window.removeEventListener('resize', updateTabFade);
    }, [updateTabFade, driver, activeTab, selectedDatabasesState.length]);

    // Step the tab strip left/right (used by the edge arrows).
    const scrollTabs = useCallback((dir: -1 | 1) => {
        const el = tabBarRef.current;
        if (!el) return;
        el.scrollBy({left: dir * el.clientWidth * 0.7, behavior: 'smooth'});
    }, []);

    // ── SSH ──
    const [sshConnections, setSshConnections] = useState<SshConnection[]>([]);
    const [credentialProfiles, setCredentialProfiles] = useState<CredentialProfile[]>([]);
    const [pendingSaveAsProfileName, setPendingSaveAsProfileName] = useState<string | undefined>();
    const [isSshModalOpen, setIsSshModalOpen] = useState(false);
    const [isCredentialProfilesModalOpen, setIsCredentialProfilesModalOpen] = useState(false);
    const [sshMode, setSshMode] = useState<'existing' | 'inline'>('existing');
    const [sshTestStatus, setSshTestStatus] = useState<'idle' | 'testing' | 'success' | 'error'>(
        'idle',
    );
    const [sshTestMessage, setSshTestMessage] = useState<string | null>(null);
    const [sshTestError, setSshTestError] = useState<ClassifiedConnectionError | null>(null);
    const [sshTestLog, setSshTestLog] = useState<ConnectionTestLogEntry[]>([]);
    const [isSshDiagnosticsOpen, setIsSshDiagnosticsOpen] = useState(false);
    const sshTestProgressIdRef = useRef<string | null>(null);
    const [sshSelectionError, setSshSelectionError] = useState<string | null>(null);
    const [sshTabError, setSshTabError] = useState(false);
    // null follows the form: open while a Docker target is set.
    const [isDockerSectionOpen, setIsDockerSectionOpen] = useState<boolean | null>(null);
    const [dockerDetectState, setDockerDetect] = useState<
        | {status: 'idle'}
        | {status: 'loading'; source: string}
        | {status: 'done'; source: string; containers: DockerContainerInfo[]}
        | {status: 'error'; source: string; message: string}
    >({status: 'idle'});
    const dockerDetectSequenceRef = useRef(0);
    const [dockerFilter, setDockerFilter] = useState('');
    const sshTestSequenceRef = useRef(0);

    // ── AWS SSM ──
    const [ssmTestStatus, setSsmTestStatus] = useState<'idle' | 'testing' | 'success' | 'error'>(
        'idle',
    );
    const [ssmTestMessage, setSsmTestMessage] = useState<string | null>(null);
    const [ssmSelectionError, setSsmSelectionError] = useState<string | null>(null);

    // ── K8s ──
    const [k8sConnections, setK8sConnections] = useState<K8sConnection[]>([]);
    const [isK8sModalOpen, setIsK8sModalOpen] = useState(false);
    const [k8sMode, setK8sMode] = useState<'existing' | 'inline'>('existing');
    const [k8sAutoPort, setK8sAutoPort] = useState<{
        context: string;
        namespace: string;
        resourceType: string;
        resourceName: string;
        port: number;
    } | null>(null);
    const [k8sContexts, setK8sContexts] = useState<string[]>([]);
    const [k8sNamespaces, setK8sNamespaces] = useState<string[]>([]);
    const [k8sResources, setK8sResources] = useState<string[]>([]);
    const [k8sDiscoveryErrors, setK8sDiscoveryErrors] = useState<K8sDiscoveryErrors>({
        contexts: null,
        namespaces: null,
        resources: null,
    });
    const [k8sPathActionError, setK8sPathActionError] = useState<string | null>(null);
    const [k8sSelectionError, setK8sSelectionError] = useState<string | null>(null);
    const inlineK8sActiveRef = useRef(false);
    const inlineK8sTestActiveRef = useRef(false);
    const inlineK8sTestSequenceRef = useRef(0);

    // ── databases ──
    const [availableDatabases, setAvailableDatabases] = useState<string[]>([]);
    const [loadingDatabases, setLoadingDatabases] = useState(false);
    const [databaseLoadError, setDatabaseLoadError] = useState<string | null>(null);

    // ── connection test ──
    const [status, setStatus] = useState<'idle' | 'testing' | 'saving' | 'success' | 'error'>(
        'idle',
    );
    const [message, setMessage] = useState('');
    const [errorFeedback, setErrorFeedback] = useState<ClassifiedConnectionError | null>(null);
    const [testLog, setTestLog] = useState<ConnectionTestLogEntry[]>([]);
    const [isDiagnosticsOpen, setIsDiagnosticsOpen] = useState(false);
    const testProgressIdRef = useRef<string | null>(null);
    const [testResult, setTestResult] = useState<'success' | 'error' | null>(null);
    const [isActionPending, setIsActionPending] = useState(false);
    const [isPersistencePending, setIsPersistencePending] = useState(false);
    const [isCreatingSqliteFile, setIsCreatingSqliteFile] = useState(false);
    const actionSequenceRef = useRef(0);
    const activeActionRef = useRef<number | null>(null);
    const persistenceActionRef = useRef<number | null>(null);
    // Advance only after our own confirmed writes. A fresh read could silently
    // adopt another window's changes when retrying an appearance or tag failure.
    const recoverySnapshotRef = useRef<SavedConnection | null>(null);
    const initSequenceRef = useRef(0);

    const beginFormAction = useCallback((): number | null => {
        if (activeActionRef.current !== null || persistenceActionRef.current !== null) {
            return null;
        }

        const actionId = ++actionSequenceRef.current;
        activeActionRef.current = actionId;
        setIsActionPending(true);
        return actionId;
    }, []);

    const finishFormAction = useCallback((actionId: number) => {
        if (activeActionRef.current !== actionId) return;
        activeActionRef.current = null;
        setIsActionPending(false);
    }, []);

    // ── validation errors ──
    const [nameError, setNameError] = useState(false);
    const nameInputRef = useRef<HTMLInputElement>(null);
    const [databasesTabError, setDatabasesTabError] = useState(false);

    // ── appearance ──
    const [appearance, setAppearance] = useState<ConnectionAppearance>(
        initialConnection?.appearance ?? {},
    );

    // ── tags ──
    const [tagIds, setTagIds] = useState<string[]>(initialConnection?.tag_ids ?? []);

    // ── environment ── ("" = unclassified)
    const [environment, setEnvironment] = useState<string>(initialConnection?.environment ?? '');
    // Stable UUID used as connectionId for icon uploads on new connections.
    // The backend mints its own id on save_connection, so we use this temp id
    // for the icon filename. After save, set_connection_appearance persists the
    // appearance (including the icon path which refs this temp id) under the
    // real connection id. Because cascade_delete_if_image uses the stored path
    // directly, cleanup works correctly despite the temp-id prefix in the filename.
    const generatedId = useMemo(() => crypto.randomUUID(), []);
    const effectiveConnectionId = initialConnection?.id ?? generatedId;

    // ── orphan-icon cleanup on cancel ──
    // Mirror appearance into a ref so the unmount cleanup can read the latest value
    // without being re-registered on every render (empty-deps effect).
    const appearanceRef = useRef(appearance);
    useEffect(() => {
        appearanceRef.current = appearance;
    }, [appearance]);

    // Track whether the modal was successfully saved; if not, delete any
    // images that were uploaded during this session but not committed.
    const wasSavedRef = useRef(false);
    const originalImagePath = useRef<string | null>(
        initialConnection?.appearance?.icon?.type === 'image'
            ? initialConnection.appearance.icon.path
            : null,
    );
    // All icon paths uploaded during this modal session (may include superseded picks).
    const uploadedPathsRef = useRef<string[]>([]);

    const handleImageUploaded = useCallback((path: string) => {
        uploadedPathsRef.current.push(path);
    }, []);

    useEffect(() => {
        // Reset on each open so re-opening the modal starts fresh.
        wasSavedRef.current = false;
        uploadedPathsRef.current = [];
        originalImagePath.current =
            initialConnection?.appearance?.icon?.type === 'image'
                ? initialConnection.appearance.icon.path
                : null;

        return () => {
            if (wasSavedRef.current || persistenceActionRef.current !== null) {
                return;
            }
            // On cancel: delete EVERY path uploaded this session except the original
            // (the one the modal opened with). Handles "pick A then B then C then cancel".
            const original = originalImagePath.current;
            const toDelete = uploadedPathsRef.current.filter((p) => p !== original);
            toDelete.forEach((p) =>
                client.call('delete_connection_icon', {relativePath: p}).catch(() => {}),
            );
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isOpen]);

    // ── capabilities ──
    const noConnectionRequired = activeDriver?.capabilities?.no_connection_required === true;
    // A raw URI is self-contained: it carries the database (or deliberately omits
    // it, as Atlas URIs do) and the credentials, so it replaces those form fields.
    // The browser never receives a stored URI. The backend keeps it on save as
    // long as the driver is unchanged, so it still counts as present.
    const hasStoredConnectionUri =
        formData.connection_uri_in_keychain === true && initialConnection?.params.driver === driver;
    const hasConnectionUri = !!formData.connection_uri?.trim() || hasStoredConnectionUri;
    // Drivers with the `connection_uri` capability consume the raw URI verbatim:
    // host/port/username/database all derive from it, so the form only asks for
    // the connection string and an optional token (password) field.
    const isUriPassthrough = uriPassthroughEnabled(activeDriver?.capabilities);
    const isNetworkDriver =
        !noConnectionRequired &&
        activeDriver?.capabilities?.file_based === false &&
        !activeDriver?.capabilities?.folder_based;
    // A local socket needs the driver capability and a platform with Unix
    // sockets; through SSH the server dials it, so Windows can use that too.
    const supportsUnixSocket = activeDriver?.capabilities?.unix_socket === true && hasUnixSockets();
    const tunnelEnabled =
        !!formData.ssh_enabled || !!formData.k8s_enabled || !!formData.ssm_enabled;
    const socketPathSet = !!formData.unix_socket_path?.trim();
    const canUseSocket = isSocketEligible(activeDriver?.capabilities, formData);
    const socketMode = canUseSocket && formData.unix_socket_path !== undefined;
    // The socket replaces host:port at the destination: dialed by the SSH
    // server when SSH is enabled, locally otherwise (capability-gated). K8s
    // and AWS SSM tunnels ignore it (TCP forwards only).
    const usesForwardSocket = !!formData.ssh_enabled && socketPathSet;
    const usesLocalSocket = supportsUnixSocket && !tunnelEnabled && socketPathSet;
    const usesSocket = usesForwardSocket || usesLocalSocket;
    const dockerTargetSet = !!(
        formData.docker_container?.trim() ||
        formData.docker_compose_service?.trim() ||
        formData.docker_compose_project?.trim() ||
        formData.docker_network?.trim()
    );
    // The tunnel resolves a Docker target itself, so the host field is unused.
    // Only a container or a service makes one (a project or network narrows it).
    const dockerTargetResolves = !!(
        formData.docker_container?.trim() || formData.docker_compose_service?.trim()
    );
    const needsHost =
        !usesSocket && !(dockerTargetResolves && !formData.k8s_enabled && !formData.ssm_enabled);
    // Detected containers belong to the login they were listed with, including
    // a saved profile's host, which Manage can change under the same id.
    const dockerSshProfile =
        sshMode === 'existing'
            ? sshConnections.find((conn) => conn.id === formData.ssh_connection_id)
            : undefined;
    const dockerDetectSource = formData.ssh_enabled
        ? JSON.stringify([
              sshMode,
              formData.ssh_connection_id,
              dockerSshProfile?.user,
              dockerSshProfile?.host,
              dockerSshProfile?.port,
              formData.ssh_user,
              formData.ssh_host,
              formData.ssh_port,
          ])
        : 'local';
    // Both selectors set: the backend refuses the target, so Test and Save stop here.
    const dockerSelectorConflict =
        !formData.k8s_enabled &&
        !formData.ssm_enabled &&
        !!formData.docker_container?.trim() &&
        !!formData.docker_compose_service?.trim();
    const dockerDetect =
        dockerDetectState.status !== 'idle' && dockerDetectState.source !== dockerDetectSource
            ? ({status: 'idle'} as const)
            : dockerDetectState;
    const socketPathIssue = unixSocketPathIssue(formData.unix_socket_path ?? '');
    const socketPathPlaceholder = isPostgresDialect
        ? '/var/run/postgresql/.s.PGSQL.5432'
        : formData.ssh_enabled
          ? '/var/run/mysqld/mysqld.sock'
          : '/tmp/mysql.sock';
    const k8sDefaultPort = activeDriver?.default_port ?? undefined;
    // Derive K8s ports instead of seeding formData so edit flows with no saved port are covered.
    const getK8sAutoPort = (params: Partial<ConnectionParams>) =>
        k8sAutoPort &&
        params.k8s_context === k8sAutoPort.context &&
        params.k8s_namespace === k8sAutoPort.namespace &&
        params.k8s_resource_type === k8sAutoPort.resourceType &&
        params.k8s_resource_name === k8sAutoPort.resourceName
            ? k8sAutoPort.port
            : undefined;
    const resolveK8sPort = (params: Partial<ConnectionParams>) =>
        params.k8s_enabled && k8sMode === 'inline'
            ? (params.k8s_port ?? getK8sAutoPort(params) ?? k8sDefaultPort)
            : params.k8s_port;
    const effectiveK8sPort = resolveK8sPort(formData);
    const connectionStringEnabled =
        activeDriver?.capabilities?.connection_string ??
        activeDriver?.capabilities?.connectionString ??
        true;
    const connectionStringPlaceholder =
        activeDriver?.capabilities?.connection_string_example?.trim() ||
        activeDriver?.capabilities?.connectionStringExample?.trim() ||
        t('newConnection.connectionStringPlaceholder', {
            defaultValue: 'e.g. mysql://user:pass@localhost:3306/db',
        });
    const isFlatMultiDbDriver = isMultiDatabaseCapable(activeDriver?.capabilities);
    const schemaBasedMultiDbCapable = isSchemaBasedMultiDbCapable(activeDriver?.capabilities);
    // Whether the connection has actually opted into database-selection browsing,
    // not just whether the driver is *capable* of it. A traditional single-DB
    // PostgreSQL connection (plain string database) has the capability but has
    // NOT opted in — its save should keep the plain string, and the "Select at
    // least one database" validation must not fire for it.
    //
    // Flat multi-db drivers (MySQL) have no single-database mode, so capability
    // alone is the gate. Schema-based drivers (PostgreSQL) use the explicit
    // opt-in checkbox state — NOT the database param — because the empty-string
    // default of a new/edited form is indistinguishable from the persisted "all
    // databases" signal, so the form must not infer opt-in from formData.database
    // alone.
    const isOptedInMultiDb =
        isFlatMultiDbDriver ||
        (schemaBasedMultiDbCapable
            ? optedIntoSchemaMultiDb
            : hasOptedIntoDatabaseSelection(activeDriver?.capabilities, formData.database ?? ''));
    const connectionStringExamples =
        activeDriver?.capabilities?.connection_string_examples ??
        activeDriver?.capabilities?.connectionStringExamples ??
        [];
    const selectedConnectionStringExample = connectionStringExamples.find(
        (example) => example.value === connectionString,
    );
    // Flat single-database store (e.g. Meilisearch): no database to select or name.
    const singleDatabase = activeDriver?.capabilities?.single_database === true;
    const hostField = activeDriver?.connection_fields?.host;
    const portField = activeDriver?.connection_fields?.port;
    const usernameField = activeDriver?.connection_fields?.username;
    const passwordField = activeDriver?.connection_fields?.password;
    const databaseField = activeDriver?.connection_fields?.database;
    // A flat multi-database plugin can ask for a database besides the selection
    // (e.g. the `namespace/database` a SurrealDB user signs in to). Its input on
    // the Databases tab edits `formData.database`, which is saved as
    // `default_database` and sent while no database is selected.
    const showsDefaultDatabaseInput = hasDefaultDatabaseInput(activeDriver);
    const defaultDatabase =
        showsDefaultDatabaseInput && typeof formData.database === 'string'
            ? formData.database.trim()
            : '';

    // ── plugin slot: connection-modal.connection_content ──
    const slotRegistry = usePluginSlotRegistry();
    const onDatabaseChange = useCallback((value: string) => {
        setFormData((prev) => ({...prev, database: value}));
    }, []);
    const dbFieldSlotContext = useMemo(
        () => ({
            driver,
            database: typeof formData.database === 'string' ? formData.database : '',
            onDatabaseChange,
            connectionName: name,
        }),
        [driver, formData.database, onDatabaseChange, name],
    );
    const hasConnectionContentSlot =
        noConnectionRequired &&
        slotRegistry.getSlotContributions('connection-modal.connection_content', dbFieldSlotContext)
            .length > 0;

    // ── plugin slot: connection-modal.extra_fields ──
    // Plugins render their own connection fields (e.g. an AWS region select)
    // and write them into the opaque `extra` map via `setExtraField`.
    const setExtraField = useCallback((key: string, value: string) => {
        setFormData((prev) => ({
            ...prev,
            extra: updateExtraField(prev.extra, key, value),
        }));
    }, []);
    // A plugin whose driver authenticates without a database login (Windows
    // integrated authentication, IAM, ...) can ask the host to hide its
    // username/password inputs. Hiding also clears both values so a stale
    // login never reaches the driver. The flag is reset on driver change and
    // whenever the modal is re-initialised, so it never leaks between drivers.
    const [credentialFieldsHidden, setCredentialFieldsHiddenState] = useState(false);
    const setCredentialFieldsHidden = useCallback((hidden: boolean) => {
        setCredentialFieldsHiddenState(hidden);
        if (hidden) {
            setFormData((prev) => ({
                ...prev,
                username: '',
                password: '',
                credential_profile_id: undefined,
            }));
        }
    }, []);
    const setSecretField = useCallback((key: string, value: string) => {
        const normalizedKey = key.trim();
        if (!normalizedKey) return;
        setPluginSecretChanges((previous) => ({
            ...previous,
            [normalizedKey]: value === '' ? null : value,
        }));
    }, []);
    const secretFields = useMemo(() => {
        const storedKeys =
            initialConnection?.params.driver === driver
                ? (initialConnection.plugin_secret_keys ?? [])
                : [];
        const keys = new Set([...storedKeys, ...Object.keys(pluginSecretChanges)]);
        return Object.fromEntries(
            Array.from(keys).map((key): [string, PluginSecretFieldState] => {
                const pendingValue = pluginSecretChanges[key];
                return [
                    key,
                    {
                        value: typeof pendingValue === 'string' ? pendingValue : '',
                        hasStoredValue: storedKeys.includes(key),
                        dirty: Object.hasOwn(pluginSecretChanges, key),
                    },
                ];
            }),
        );
    }, [driver, initialConnection, pluginSecretChanges]);
    const extraFieldsSlotContext = useMemo(
        () => ({
            driver,
            extra: formData.extra ?? {},
            setExtraField,
            credentialFieldsHidden,
            setCredentialFieldsHidden,
            secretFields,
            setSecretField,
        }),
        [
            driver,
            formData.extra,
            setExtraField,
            credentialFieldsHidden,
            setCredentialFieldsHidden,
            secretFields,
            setSecretField,
        ],
    );

    // ── helpers ──
    const loadSshConnectionsList = async () => {
        const result = await loadSshConnections(client);
        setSshConnections(result);
    };

    const loadCredentialProfilesList = async () => {
        const result = await loadCredentialProfiles(client);
        setCredentialProfiles(result);
    };

    const loadK8sConnectionsList = async () => {
        const result = await loadK8sConnections(client);
        setK8sConnections(result);
    };

    const setK8sDiscoveryError = useCallback((source: K8sDiscoverySource, error: string | null) => {
        setK8sDiscoveryErrors((previous) =>
            previous[source] === error ? previous : {...previous, [source]: error},
        );
    }, []);

    // Bumped on every route edit, so discovery started before one is dropped.
    const k8sDiscoveryGenerationRef = useRef(0);
    const invalidateK8sDiscovery = useCallback(() => {
        k8sDiscoveryGenerationRef.current += 1;
        invalidateK8sAsync('new-k8s-contexts');
        invalidateK8sAsync('new-k8s-namespaces');
        invalidateK8sAsync('new-k8s-resources');
        invalidateK8sAsync('new-k8s-ports');
    }, [invalidateK8sAsync]);

    const invalidateInlineK8sTest = useCallback(() => {
        invalidateK8sAsync('new-k8s-test');
        inlineK8sTestSequenceRef.current += 1;
        if (!inlineK8sTestActiveRef.current) return;

        inlineK8sTestActiveRef.current = false;
        setStatus('idle');
        setMessage('');
        setErrorFeedback(null);
        setTestResult(null);
    }, [invalidateK8sAsync]);

    useEffect(() => {
        inlineK8sActiveRef.current =
            isOpen && formData.k8s_enabled === true && k8sMode === 'inline';
    }, [formData.k8s_enabled, isOpen, k8sMode]);

    // Kubernetes through SSH uses a saved SSH profile for discovery and the tunnel.
    const k8sSshProfile = formData.k8s_ssh_mode
        ? sshConnections.find((conn) => conn.id === formData.ssh_connection_id)
        : undefined;
    // Same login as the tunnel: a nonblank user override wins over the profile's.
    const k8sSshRoute = useMemo<K8sSshRoute | undefined>(
        () =>
            formData.k8s_ssh_mode && k8sSshProfile
                ? {
                      mode: formData.k8s_ssh_mode,
                      ssh: sshProfileRequest({
                          ...k8sSshProfile,
                          user: formData.ssh_user?.trim() || k8sSshProfile.user,
                      }),
                  }
                : undefined,
        [formData.k8s_ssh_mode, formData.ssh_user, k8sSshProfile],
    );
    const k8sSshRouteRef = useRef(k8sSshRoute);
    useEffect(() => {
        k8sSshRouteRef.current = k8sSshRoute;
    }, [k8sSshRoute]);
    const withK8sRoute = useCallback(
        (options: K8sCommandOptions): K8sCommandOptions =>
            options.ssh || !k8sSshRouteRef.current
                ? options
                : {...options, ssh: k8sSshRouteRef.current},
        [],
    );

    const loadK8sContextsList = useCallback(
        async (options: K8sCommandOptions) => {
            const result = await runK8sAsync('new-k8s-contexts', () =>
                hasK8sCommandOverrides(withK8sRoute(options))
                    ? getK8sContexts(withK8sRoute(options), client)
                    : getK8sContexts(undefined, client),
            );
            if (result.status === 'success') {
                setK8sContexts(result.value);
                setK8sDiscoveryError('contexts', null);
            } else if (result.status === 'error') {
                setK8sContexts([]);
                setK8sDiscoveryError('contexts', toErrorMessage(result.error));
            }
        },
        [client, runK8sAsync, setK8sDiscoveryError, withK8sRoute],
    );

    const loadK8sNamespacesList = useCallback(
        async (context: string, options: K8sCommandOptions) => {
            const result = await runK8sAsync('new-k8s-namespaces', () =>
                hasK8sCommandOverrides(withK8sRoute(options))
                    ? getK8sNamespaces(context, withK8sRoute(options), client)
                    : getK8sNamespaces(context, undefined, client),
            );
            if (result.status === 'success') {
                setK8sNamespaces(result.value);
                setK8sDiscoveryError('namespaces', null);
            } else if (result.status === 'error') {
                setK8sNamespaces([]);
                setK8sDiscoveryError('namespaces', toErrorMessage(result.error));
            }
        },
        [client, runK8sAsync, setK8sDiscoveryError, withK8sRoute],
    );

    const loadK8sResourcesList = useCallback(
        async (
            context: string,
            namespace: string,
            resourceType: string,
            options: K8sCommandOptions,
        ) => {
            const result = await runK8sAsync('new-k8s-resources', () =>
                hasK8sCommandOverrides(withK8sRoute(options))
                    ? getK8sResources(
                          context,
                          namespace,
                          resourceType,
                          withK8sRoute(options),
                          client,
                      )
                    : getK8sResources(context, namespace, resourceType, undefined, client),
            );
            if (result.status === 'success') {
                setK8sResources(result.value);
                setK8sDiscoveryError('resources', null);
            } else if (result.status === 'error') {
                setK8sResources([]);
                setK8sDiscoveryError('resources', toErrorMessage(result.error));
            }
        },
        [client, runK8sAsync, setK8sDiscoveryError, withK8sRoute],
    );

    const loadK8sResourcePorts = useCallback(
        async (
            context: string,
            namespace: string,
            resourceType: string,
            resourceName: string,
            options: K8sCommandOptions,
        ) => {
            const result = await runK8sAsync('new-k8s-ports', () =>
                hasK8sCommandOverrides(withK8sRoute(options))
                    ? getK8sResourcePorts(
                          context,
                          namespace,
                          resourceType,
                          resourceName,
                          withK8sRoute(options),
                          client,
                      )
                    : getK8sResourcePorts(
                          context,
                          namespace,
                          resourceType,
                          resourceName,
                          undefined,
                          client,
                      ),
            );
            if (result.status === 'success') {
                setK8sAutoPort(
                    result.value.length === 1
                        ? {
                              context,
                              namespace,
                              resourceType,
                              resourceName,
                              port: result.value[0],
                          }
                        : null,
                );
            }
        },
        [client, runK8sAsync, withK8sRoute],
    );

    const handleInlinePathsApplied = useCallback(
        (options: K8sCommandOptions) => {
            invalidateK8sDiscovery();
            invalidateInlineK8sTest();
            setFormData((previous) => ({
                ...previous,
                k8s_kubectl_path: options.kubectl_path,
                k8s_kubeconfig_path: options.kubeconfig_path,
                k8s_context: undefined,
                k8s_namespace: undefined,
                k8s_resource_type: undefined,
                k8s_resource_name: undefined,
                k8s_port: undefined,
            }));
            setK8sAutoPort(null);
            setK8sContexts([]);
            setK8sNamespaces([]);
            setK8sResources([]);
            setK8sDiscoveryErrors({contexts: null, namespaces: null, resources: null});
            setK8sPathActionError(null);
            setK8sSelectionError(null);
            if (inlineK8sActiveRef.current) {
                void loadK8sContextsList(options);
            }
        },
        [invalidateInlineK8sTest, invalidateK8sDiscovery, loadK8sContextsList],
    );

    const pathOverrides = useK8sPathOverrides({
        client,
        onApplied: handleInlinePathsApplied,
        onDraftChanged: invalidateInlineK8sTest,
    });
    const {
        appliedOptions: appliedK8sOptions,
        ensureApplied: ensureK8sPathsApplied,
        cancelPending: cancelK8sPathValidation,
        initialize: initializeK8sPathOverrides,
        reset: resetK8sPathOverrides,
    } = pathOverrides;

    const actionSnapshot = useMemo(
        () => ({
            driver,
            name,
            formData,
            selectedDatabasesState,
            detectJsonInTextColumns,
            appearance,
            sshMode,
            k8sMode,
            effectiveK8sPort,
            isOptedInMultiDb,
            noConnectionRequired,
            initialConnection,
            kubectlPath: pathOverrides.kubectlPath,
            kubeconfigPath: pathOverrides.kubeconfigPath,
            appliedK8sOptions,
        }),
        [
            appearance,
            appliedK8sOptions,
            detectJsonInTextColumns,
            driver,
            effectiveK8sPort,
            formData,
            initialConnection,
            isOptedInMultiDb,
            k8sMode,
            name,
            noConnectionRequired,
            pathOverrides.kubeconfigPath,
            pathOverrides.kubectlPath,
            selectedDatabasesState,
            sshMode,
        ],
    );
    const actionSnapshotRef = useRef(actionSnapshot);
    useLayoutEffect(() => {
        actionSnapshotRef.current = actionSnapshot;
    }, [actionSnapshot]);

    const cancelInlineK8sWork = useCallback(() => {
        invalidateK8sDiscovery();
        invalidateK8sAsync('new-k8s-test');
        inlineK8sTestSequenceRef.current += 1;
        inlineK8sTestActiveRef.current = false;
        actionSequenceRef.current += 1;
        activeActionRef.current = null;
        initSequenceRef.current += 1;
        cancelK8sPathValidation();
    }, [cancelK8sPathValidation, invalidateK8sAsync, invalidateK8sDiscovery]);

    useEffect(() => {
        if (!isOpen) {
            cancelInlineK8sWork();
            queueMicrotask(() => {
                setIsActionPending(false);
                if (persistenceActionRef.current === null) {
                    setIsPersistencePending(false);
                }
                setStatus('idle');
                setMessage('');
                setErrorFeedback(null);
                setTestResult(null);
                setIsCreatingSqliteFile(false);
                setSshTestStatus('idle');
                setSshTestMessage(null);
                setSshTestError(null);
                setSshTestLog([]);
                setIsSshDiagnosticsOpen(false);
                sshTestProgressIdRef.current = null;
                setSshSelectionError(null);
                setSshTabError(false);
                setTestLog([]);
                setIsDiagnosticsOpen(false);
                testProgressIdRef.current = null;
                setPendingSaveAsProfileName(undefined);
            });
        }
    }, [cancelInlineK8sWork, isOpen]);

    const handleClose = useCallback(() => {
        if (persistenceActionRef.current !== null) return;
        cancelInlineK8sWork();
        setIsActionPending(false);
        resetK8sPathOverrides();
        onClose();
    }, [cancelInlineK8sWork, onClose, resetK8sPathOverrides]);

    const onPluginConnectionCreated = useCallback(async () => {
        // Plugin imports do not persist the host form’s appearance. Closing discards its draft icons.
        await onSave?.();
    }, [onSave]);
    const creationActionContext = useMemo(
        () => ({
            driver,
            connectionName: name,
            onConnectionCreated: async () => {
                await onPluginConnectionCreated();
                handleClose();
            },
        }),
        [driver, name, onPluginConnectionCreated, handleClose],
    );
    const setupSlotContext = useMemo(
        () => ({
            driver,
            connectionId: initialConnection?.id ?? null,
            isEditing,
            onConnectionCreated: onPluginConnectionCreated,
            onClose: handleClose,
        }),
        [driver, initialConnection?.id, isEditing, onPluginConnectionCreated, handleClose],
    );

    const ensureInlineK8sPaths = useCallback(async (): Promise<InlineK8sPathCheck> => {
        if (k8sMode !== 'inline') {
            return {allowed: true};
        }
        if (!formData.k8s_enabled) {
            return {allowed: true, options: appliedK8sOptions};
        }

        const result = await ensureK8sPathsApplied();
        if (result.status === 'invalid') {
            return {allowed: false, reason: 'invalid'};
        }
        if (result.status === 'applied') {
            return {allowed: false, reason: 'applied'};
        }

        return {allowed: true, options: result.options};
    }, [appliedK8sOptions, ensureK8sPathsApplied, formData.k8s_enabled, k8sMode]);

    const preflightFormAction = useCallback(async () => {
        const actionId = beginFormAction();
        if (actionId === null) return null;
        const startingSnapshot = actionSnapshotRef.current;

        try {
            const inlinePaths: InlineK8sPathCheck = hasPluginSetup
                ? {allowed: true}
                : await ensureInlineK8sPaths();
            if (activeActionRef.current !== actionId) {
                finishFormAction(actionId);
                return null;
            }
            if (!inlinePaths.allowed && inlinePaths.reason === 'applied') {
                setK8sPathActionError(t('k8sConnections.pathSelectionReset'));
                finishFormAction(actionId);
                return null;
            }
            if (actionSnapshotRef.current !== startingSnapshot) {
                finishFormAction(actionId);
                return null;
            }
            if (!inlinePaths.allowed) {
                setK8sPathActionError(t('k8sConnections.pathValidationFailed'));
                finishFormAction(actionId);
                return null;
            }

            setK8sPathActionError(null);
            return {actionId, startingSnapshot, inlinePaths};
        } catch (error) {
            finishFormAction(actionId);
            throw error;
        }
    }, [beginFormAction, ensureInlineK8sPaths, finishFormAction, hasPluginSetup, t]);

    const withInlineK8sPaths = useCallback(
        (
            params: Partial<ConnectionParams>,
            options?: K8sCommandOptions,
        ): Partial<ConnectionParams> => {
            const next = {...params};
            if (k8sMode === 'inline') {
                next.k8s_kubectl_path = options?.kubectl_path;
                next.k8s_kubeconfig_path = options?.kubeconfig_path;
            } else {
                delete next.k8s_kubectl_path;
                delete next.k8s_kubeconfig_path;
            }
            return next;
        },
        [k8sMode],
    );

    const validateInlineK8sSelection = useCallback((): boolean => {
        if (!formData.k8s_enabled || k8sMode !== 'inline') {
            setK8sSelectionError(null);
            return true;
        }

        let errorKey: string | null = null;
        if (formData.k8s_ssh_mode && !k8sSshProfile) {
            errorKey = 'newConnection.k8sSshProfileRequired';
        } else if (!formData.k8s_context) {
            errorKey = 'k8sConnections.errors.contextRequired';
        } else if (!formData.k8s_namespace) {
            errorKey = 'k8sConnections.errors.namespaceRequired';
        } else if (!isK8sResourceType(formData.k8s_resource_type)) {
            errorKey = 'k8sConnections.errors.resourceTypeInvalid';
        } else if (!formData.k8s_resource_name) {
            errorKey = 'k8sConnections.errors.resourceNameRequired';
        } else if (
            effectiveK8sPort == null ||
            !Number.isInteger(effectiveK8sPort) ||
            effectiveK8sPort < 1 ||
            effectiveK8sPort > 65535
        ) {
            errorKey = 'k8sConnections.errors.portInvalid';
        }

        if (errorKey) {
            setK8sSelectionError(t(errorKey));
            setActiveTab('general');
            return false;
        }

        setK8sSelectionError(null);
        return true;
    }, [
        effectiveK8sPort,
        formData.k8s_context,
        formData.k8s_enabled,
        formData.k8s_namespace,
        formData.k8s_resource_name,
        formData.k8s_resource_type,
        formData.k8s_ssh_mode,
        k8sMode,
        k8sSshProfile,
        t,
    ]);

    const validateInlineSshSelection = useCallback((): boolean => {
        if (!formData.ssh_enabled) {
            setSshSelectionError(null);
            setSshTabError(false);
            return true;
        }

        let errorKey: string | null = null;
        if (sshMode === 'existing') {
            if (!formData.ssh_connection_id) {
                errorKey = 'sshConnections.errors.connectionRequired';
            }
        } else if (!formData.ssh_host?.trim()) {
            errorKey = 'sshConnections.errors.hostRequired';
        } else if (!formData.ssh_user?.trim()) {
            errorKey = 'sshConnections.errors.userRequired';
        } else if (
            formData.ssh_port == null ||
            !Number.isInteger(formData.ssh_port) ||
            formData.ssh_port < 1 ||
            formData.ssh_port > 65535
        ) {
            errorKey = 'sshConnections.errors.portInvalid';
        }

        if (errorKey) {
            setSshSelectionError(t(errorKey));
            setSshTabError(true);
            setActiveTab('general');
            return false;
        }

        setSshSelectionError(null);
        setSshTabError(false);
        return true;
    }, [
        formData.ssh_connection_id,
        formData.ssh_enabled,
        formData.ssh_host,
        formData.ssh_port,
        formData.ssh_user,
        sshMode,
        t,
    ]);

    // The conflict alert sits in the Docker section; open it so the reason shows.
    const validateDockerSelection = (): boolean => {
        if (!dockerSelectorConflict) return true;
        setActiveTab('general');
        setIsDockerSectionOpen(true);
        return false;
    };

    const validateInlineSsmSelection = useCallback((): boolean => {
        if (!formData.ssm_enabled) {
            setSsmSelectionError(null);
            return true;
        }

        const port = Number(formData.port);
        let errorKey: string | null = null;
        if (!formData.ssm_target?.trim()) {
            errorKey = 'newConnection.ssmTargetRequired';
        } else if (!Number.isInteger(port) || port < 1 || port > 65535) {
            errorKey = 'newConnection.ssmPortRequired';
        }

        if (errorKey) {
            setSsmSelectionError(t(errorKey));
            setActiveTab('general');
            return false;
        }

        setSsmSelectionError(null);
        return true;
    }, [formData.port, formData.ssm_enabled, formData.ssm_target, t]);

    // The SSH login the form describes, as `test_ssh_connection` and
    // `list_docker_containers` take it. Null, with the error shown, when the
    // selected saved profile no longer exists.
    const buildSshLoginRequest = (): {
        ssh: Partial<SshConnection>;
        dbConnectionId?: string;
        target: string;
    } | null => {
        if (sshMode === 'existing') {
            const selected = sshConnections.find((conn) => conn.id === formData.ssh_connection_id);
            if (!selected) {
                setSshSelectionError(t('sshConnections.errors.connectionMissing'));
                setSshTabError(true);
                return null;
            }
            const effectiveUser = formData.ssh_user?.trim() || selected.user;
            return {
                ssh:
                    effectiveUser !== selected.user ? {...selected, user: effectiveUser} : selected,
                target: `${effectiveUser}@${selected.host}:${selected.port}`,
            };
        }
        const port = formData.ssh_port || 22;
        return {
            ssh: {
                host: formData.ssh_host,
                port,
                user: formData.ssh_user,
                password: formData.ssh_password,
                key_file: formData.ssh_key_file,
                key_passphrase: formData.ssh_key_passphrase,
                allow_passphrase_prompt: formData.ssh_allow_passphrase_prompt,
            },
            // Keychain fallback only when the password field was left
            // untouched: a dirty (even cleared) field expresses intent to
            // test with exactly what is typed.
            dbConnectionId: sshPasswordDirty ? undefined : initialConnection?.id,
            target: `${formData.ssh_user}@${formData.ssh_host}:${port}`,
        };
    };

    // Lists the running containers on the SSH host, or on this machine
    // without SSH, so one can be picked instead of typed.
    const detectDockerContainers = async () => {
        let login: ReturnType<typeof buildSshLoginRequest> = null;
        if (formData.ssh_enabled) {
            if (!validateInlineSshSelection()) return;
            login = buildSshLoginRequest();
            if (!login) return;
        }
        const sequence = ++dockerDetectSequenceRef.current;
        const source = dockerDetectSource;
        setDockerDetect({status: 'loading', source});
        try {
            const containers = await listDockerContainers(
                login?.ssh ?? null,
                {dbConnectionId: login?.dbConnectionId},
                client,
            );
            if (dockerDetectSequenceRef.current !== sequence) return;
            setDockerDetect({status: 'done', source, containers});
        } catch (err) {
            if (dockerDetectSequenceRef.current !== sequence) return;
            setDockerDetect({status: 'error', source, message: toErrorMessage(err)});
        }
    };

    // A Compose container is saved by project and service: those labels
    // survive recreation, while the generated container name may not.
    const selectDockerContainer = (container: DockerContainerInfo) => {
        invalidateSshTest();
        setFormData((previous) => ({
            ...previous,
            docker_container: container.compose_service ? undefined : container.name,
            docker_compose_project: container.compose_service
                ? (container.compose_project ?? undefined)
                : undefined,
            docker_compose_service: container.compose_service ?? undefined,
            docker_network:
                previous.docker_network && container.networks.includes(previous.docker_network)
                    ? previous.docker_network
                    : undefined,
        }));
    };

    const testSshTunnel = async () => {
        if (!validateInlineSshSelection()) return;
        const login = buildSshLoginRequest();
        if (!login) {
            setSshTestStatus('idle');
            return;
        }

        const sequence = ++sshTestSequenceRef.current;
        setSshTestStatus('testing');
        setSshTestMessage(null);
        setSshTestError(null);
        setSshTestLog([]);
        setIsSshDiagnosticsOpen(false);
        const progressId = crypto.randomUUID();
        sshTestProgressIdRef.current = progressId;
        let unlistenProgress: (() => void) | null = null;

        try {
            unlistenProgress = await client.subscribe('connection-test-progress', (payload) => {
                if (payload.id !== sshTestProgressIdRef.current) return;
                const entry: ConnectionTestLogEntry = {
                    step: payload.step,
                    status: payload.status,
                    detail: payload.detail ?? null,
                    timestamp: Date.now(),
                };
                setSshTestLog((previous) => [...previous, entry]);
            });

            await testSshConnection(
                login.ssh,
                {dbConnectionId: login.dbConnectionId, progressId},
                client,
            );
            if (sshTestSequenceRef.current !== sequence) return;
            setSshTestStatus('success');
            setSshTestMessage(t('newConnection.sshTestSuccess', {target: login.target}));
        } catch (err) {
            if (sshTestSequenceRef.current !== sequence) return;
            setSshTestStatus('error');
            setSshTestError(classifyConnectionError(toErrorMessage(err)));
            setIsSshDiagnosticsOpen(true);
        } finally {
            // The failing step's event can arrive after the invoke rejects — keep
            // the subscription alive briefly; stale ids are filtered regardless.
            const unlisten = unlistenProgress;
            if (unlisten) {
                setTimeout(unlisten, 1000);
            }
        }
    };

    // Abandons the in-flight SSH test: the invoke keeps running in the backend
    // but its result and any late progress events are discarded.
    const cancelSshTest = () => {
        if (sshTestStatus !== 'testing') return;
        sshTestSequenceRef.current += 1;
        sshTestProgressIdRef.current = null;
        setSshTestStatus('idle');
        setSshTestMessage(null);
        setSshTestLog((previous) => [
            ...previous,
            {
                step: 'cancelled',
                status: 'cancelled',
                detail: null,
                timestamp: Date.now(),
            },
        ]);
        setIsSshDiagnosticsOpen(true);
    };

    const handleInlineContextChange = useCallback(
        (value: string) => {
            invalidateK8sAsync('new-k8s-namespaces');
            invalidateK8sAsync('new-k8s-resources');
            invalidateK8sAsync('new-k8s-ports');
            invalidateInlineK8sTest();
            setK8sSelectionError(null);
            setFormData((previous) => ({
                ...previous,
                k8s_context: value || undefined,
                k8s_namespace: undefined,
                k8s_resource_name: undefined,
            }));
            setK8sNamespaces([]);
            setK8sResources([]);
            setK8sAutoPort(null);
            setK8sDiscoveryError('namespaces', null);
            setK8sDiscoveryError('resources', null);
            setK8sPathActionError(null);
            if (value) {
                void loadK8sNamespacesList(value, appliedK8sOptions);
            }
        },
        [
            appliedK8sOptions,
            invalidateInlineK8sTest,
            invalidateK8sAsync,
            loadK8sNamespacesList,
            setK8sDiscoveryError,
        ],
    );

    const handleInlineNamespaceChange = useCallback(
        (value: string) => {
            invalidateK8sAsync('new-k8s-resources');
            invalidateK8sAsync('new-k8s-ports');
            invalidateInlineK8sTest();
            setK8sSelectionError(null);
            setFormData((previous) => ({
                ...previous,
                k8s_namespace: value || undefined,
                k8s_resource_name: undefined,
            }));
            setK8sResources([]);
            setK8sAutoPort(null);
            setK8sDiscoveryError('resources', null);
            if (formData.k8s_context && value && formData.k8s_resource_type) {
                void loadK8sResourcesList(
                    formData.k8s_context,
                    value,
                    formData.k8s_resource_type,
                    appliedK8sOptions,
                );
            }
        },
        [
            appliedK8sOptions,
            formData.k8s_context,
            formData.k8s_resource_type,
            invalidateInlineK8sTest,
            invalidateK8sAsync,
            loadK8sResourcesList,
            setK8sDiscoveryError,
        ],
    );

    const handleInlineResourceTypeChange = useCallback(
        (value: string) => {
            invalidateK8sAsync('new-k8s-resources');
            invalidateK8sAsync('new-k8s-ports');
            invalidateInlineK8sTest();
            setK8sSelectionError(null);
            setFormData((previous) => ({
                ...previous,
                k8s_resource_type: value || undefined,
                k8s_resource_name: undefined,
            }));
            setK8sResources([]);
            setK8sAutoPort(null);
            setK8sDiscoveryError('resources', null);
            if (formData.k8s_context && formData.k8s_namespace && value) {
                void loadK8sResourcesList(
                    formData.k8s_context,
                    formData.k8s_namespace,
                    value,
                    appliedK8sOptions,
                );
            }
        },
        [
            appliedK8sOptions,
            formData.k8s_context,
            formData.k8s_namespace,
            invalidateInlineK8sTest,
            invalidateK8sAsync,
            loadK8sResourcesList,
            setK8sDiscoveryError,
        ],
    );

    const handleInlineResourceNameChange = useCallback(
        (value: string) => {
            invalidateK8sAsync('new-k8s-ports');
            invalidateInlineK8sTest();
            setK8sSelectionError(null);
            setFormData((previous) => ({
                ...previous,
                k8s_resource_name: value || undefined,
            }));
            setK8sAutoPort(null);
            if (
                formData.k8s_context &&
                formData.k8s_namespace &&
                formData.k8s_resource_type === 'service' &&
                value &&
                formData.k8s_port == null
            ) {
                void loadK8sResourcePorts(
                    formData.k8s_context,
                    formData.k8s_namespace,
                    formData.k8s_resource_type,
                    value,
                    appliedK8sOptions,
                );
            }
        },
        [
            appliedK8sOptions,
            formData.k8s_context,
            formData.k8s_namespace,
            formData.k8s_port,
            formData.k8s_resource_type,
            invalidateInlineK8sTest,
            invalidateK8sAsync,
            loadK8sResourcePorts,
        ],
    );

    const handleInlinePortChange = useCallback(
        (value: string) => {
            invalidateK8sAsync('new-k8s-ports');
            invalidateInlineK8sTest();
            setK8sSelectionError(null);
            const isManual = value !== '';
            setFormData((previous) => ({
                ...previous,
                k8s_port: isManual ? Number(value) : undefined,
            }));
            setK8sAutoPort(null);
            if (
                !isManual &&
                formData.k8s_context &&
                formData.k8s_namespace &&
                formData.k8s_resource_type === 'service' &&
                formData.k8s_resource_name
            ) {
                void loadK8sResourcePorts(
                    formData.k8s_context,
                    formData.k8s_namespace,
                    formData.k8s_resource_type,
                    formData.k8s_resource_name,
                    appliedK8sOptions,
                );
            }
        },
        [
            appliedK8sOptions,
            formData.k8s_context,
            formData.k8s_namespace,
            formData.k8s_resource_name,
            formData.k8s_resource_type,
            invalidateInlineK8sTest,
            invalidateK8sAsync,
            loadK8sResourcePorts,
        ],
    );

    const handleK8sModeChange = useCallback(
        (mode: 'existing' | 'inline') => {
            invalidateK8sDiscovery();
            invalidateInlineK8sTest();
            setK8sMode(mode);
            setK8sContexts([]);
            setK8sNamespaces([]);
            setK8sResources([]);
            setK8sAutoPort(null);
            setK8sDiscoveryErrors({contexts: null, namespaces: null, resources: null});
            setK8sPathActionError(null);
            setK8sSelectionError(null);

            if (mode === 'existing') {
                resetK8sPathOverrides();
                setFormData((previous) => ({
                    ...previous,
                    k8s_context: undefined,
                    k8s_namespace: undefined,
                    k8s_resource_type: undefined,
                    k8s_resource_name: undefined,
                    k8s_port: undefined,
                    k8s_kubectl_path: undefined,
                    k8s_kubeconfig_path: undefined,
                }));
                return;
            }

            const options: K8sCommandOptions = {
                kubectl_path: formData.k8s_kubectl_path,
                kubeconfig_path: formData.k8s_kubeconfig_path,
            };
            initializeK8sPathOverrides(options);
            setFormData((previous) => ({
                ...previous,
                k8s_connection_id: undefined,
            }));
            if (isOpen && formData.k8s_enabled) {
                void loadK8sContextsList(options);
            }
        },
        [
            formData.k8s_enabled,
            formData.k8s_kubeconfig_path,
            formData.k8s_kubectl_path,
            initializeK8sPathOverrides,
            invalidateInlineK8sTest,
            invalidateK8sDiscovery,
            isOpen,
            loadK8sContextsList,
            resetK8sPathOverrides,
        ],
    );

    // A new kubectl location or SSH profile invalidates the picked workload.
    const changeK8sSshRoute = useCallback(
        (patch: {k8s_ssh_mode?: K8sSshMode; ssh_connection_id?: string}) => {
            invalidateK8sDiscovery();
            invalidateInlineK8sTest();
            setK8sContexts([]);
            setK8sNamespaces([]);
            setK8sResources([]);
            setK8sAutoPort(null);
            setK8sDiscoveryErrors({contexts: null, namespaces: null, resources: null});
            setK8sSelectionError(null);
            // Path overrides are validated on this machine; on the SSH host
            // kubectl and its kubeconfig use that host's defaults.
            const mode = 'k8s_ssh_mode' in patch ? patch.k8s_ssh_mode : formData.k8s_ssh_mode;
            const remote = mode === 'remote';
            if (remote) resetK8sPathOverrides();
            // The cluster is reached through a saved SSH profile only, so put the
            // SSH route on that profile too and drop any inline login it held:
            // the backend would otherwise dial with those hidden values.
            if (mode) {
                setSshMode('existing');
                setSshPasswordDirty(false);
            }
            setFormData((previous) => ({
                ...previous,
                ...patch,
                ...(mode
                    ? {
                          ssh_host: undefined,
                          ssh_user: undefined,
                          ssh_password: undefined,
                          ssh_key_file: undefined,
                          ssh_key_passphrase: undefined,
                      }
                    : {}),
                k8s_context: undefined,
                k8s_namespace: undefined,
                k8s_resource_type: undefined,
                k8s_resource_name: undefined,
                k8s_port: undefined,
                ...(remote ? {k8s_kubectl_path: undefined, k8s_kubeconfig_path: undefined} : {}),
            }));
        },
        [
            formData.k8s_ssh_mode,
            invalidateInlineK8sTest,
            invalidateK8sDiscovery,
            resetK8sPathOverrides,
        ],
    );

    const k8sRouteKey = `${formData.k8s_ssh_mode ?? ''}|${k8sSshProfile?.id ?? ''}`;
    const previousK8sRouteKey = useRef(k8sRouteKey);
    useEffect(() => {
        if (previousK8sRouteKey.current === k8sRouteKey) return;
        previousK8sRouteKey.current = k8sRouteKey;
        if (inlineK8sActiveRef.current && (!formData.k8s_ssh_mode || k8sSshProfile)) {
            void loadK8sContextsList(appliedK8sOptions);
        }
    }, [appliedK8sOptions, formData.k8s_ssh_mode, k8sRouteKey, k8sSshProfile, loadK8sContextsList]);

    // Editing the profile (Manage) or the user override can point the login
    // elsewhere: what was discovered and picked there belongs to the old one.
    const k8sSshDestination =
        formData.k8s_ssh_mode && k8sSshProfile
            ? `${k8sSshProfile.id}|${formData.ssh_user?.trim() || k8sSshProfile.user}@${k8sSshProfile.host}:${k8sSshProfile.port}`
            : '';
    const previousK8sSshDestination = useRef(k8sSshDestination);
    useEffect(() => {
        const previous = previousK8sSshDestination.current;
        previousK8sSshDestination.current = k8sSshDestination;
        if (!previous || !k8sSshDestination || previous === k8sSshDestination) return;
        if (previous.split('|')[0] !== k8sSshDestination.split('|')[0]) return;
        invalidateK8sDiscovery();
        invalidateInlineK8sTest();
        setK8sContexts([]);
        setK8sNamespaces([]);
        setK8sResources([]);
        setK8sAutoPort(null);
        setK8sDiscoveryErrors({contexts: null, namespaces: null, resources: null});
        setFormData((current) => ({
            ...current,
            k8s_context: undefined,
            k8s_namespace: undefined,
            k8s_resource_type: undefined,
            k8s_resource_name: undefined,
            k8s_port: undefined,
        }));
        if (inlineK8sActiveRef.current) {
            void loadK8sContextsList(appliedK8sOptions);
        }
    }, [
        appliedK8sOptions,
        invalidateInlineK8sTest,
        invalidateK8sDiscovery,
        k8sSshDestination,
        loadK8sContextsList,
    ]);

    const handleK8sEnabledChange = useCallback(
        (enabled: boolean) => {
            setK8sSelectionError(null);
            setFormData((previous) => ({
                ...previous,
                k8s_enabled: enabled,
                ssh_enabled: enabled ? false : previous.ssh_enabled,
                ssm_enabled: enabled ? false : previous.ssm_enabled,
            }));
            if (!enabled) {
                invalidateK8sDiscovery();
                invalidateInlineK8sTest();
                return;
            }
            if (isOpen && k8sMode === 'inline') {
                void loadK8sContextsList(appliedK8sOptions);
            }
        },
        [
            appliedK8sOptions,
            invalidateInlineK8sTest,
            invalidateK8sDiscovery,
            isOpen,
            k8sMode,
            loadK8sContextsList,
        ],
    );

    const handleSsmEnabledChange = useCallback(
        (enabled: boolean) => {
            setSsmTestStatus('idle');
            setSsmTestMessage(null);
            setFormData((previous) => ({
                ...previous,
                ssm_enabled: enabled,
                ssh_enabled: enabled ? false : previous.ssh_enabled,
                k8s_enabled: enabled ? false : previous.k8s_enabled,
            }));
            if (enabled && formData.k8s_enabled) {
                invalidateK8sDiscovery();
                invalidateInlineK8sTest();
            }
        },
        [formData.k8s_enabled, invalidateInlineK8sTest, invalidateK8sDiscovery],
    );

    // Any edit invalidates a previous SSM test: a stale green check must not
    // survive a changed target, profile or region.
    const updateSsmField = useCallback(
        (field: 'ssm_target' | 'ssm_profile' | 'ssm_region', value: string) => {
            setSsmTestStatus('idle');
            setSsmTestMessage(null);
            setSsmSelectionError(null);
            setFormData((previous) => ({...previous, [field]: value}));
        },
        [],
    );

    const testSsmTunnel = useCallback(async () => {
        if (!validateInlineSsmSelection()) return;

        const target = formData.ssm_target?.trim() ?? '';
        const port = Number(formData.port);
        setSsmTestStatus('testing');
        setSsmTestMessage(null);
        const result = await runSsmAsync('new-ssm-test', () =>
            testSsmConnection(client, {
                target,
                profile: formData.ssm_profile?.trim() || undefined,
                region: formData.ssm_region?.trim() || undefined,
                host: formData.host?.trim() || 'localhost',
                port,
            }),
        );

        if (result.status === 'stale') return;
        if (result.status === 'error') {
            setSsmTestStatus('error');
            setSsmTestMessage(toErrorMessage(result.error));
            return;
        }
        setSsmTestStatus('success');
        setSsmTestMessage(result.value);
    }, [
        client,
        formData.host,
        formData.port,
        formData.ssm_profile,
        formData.ssm_region,
        formData.ssm_target,
        runSsmAsync,
        validateInlineSsmSelection,
    ]);

    const handleSavedK8sConnectionChange = useCallback(
        (value: string) => {
            invalidateInlineK8sTest();
            setFormData((previous) => ({
                ...previous,
                k8s_connection_id: value || undefined,
            }));
        },
        [invalidateInlineK8sTest],
    );

    const updateField = <K extends keyof ConnectionParams>(
        field: K,
        value: ConnectionParams[K],
    ) => {
        setFormData((prev) => ({...prev, [field]: value}));
    };

    // Any change to the SSH configuration invalidates a previous SSH test
    // result: a stale green check must not survive an edit.
    const invalidateSshTest = useCallback(() => {
        sshTestSequenceRef.current += 1;
        sshTestProgressIdRef.current = null;
        setSshTestStatus('idle');
        setSshTestMessage(null);
        setSshTestError(null);
        setSshTestLog([]);
        setIsSshDiagnosticsOpen(false);
        setSshSelectionError(null);
        setSshTabError(false);
    }, []);

    const updateSshField = <K extends keyof ConnectionParams>(
        field: K,
        value: ConnectionParams[K],
    ) => {
        invalidateSshTest();
        updateField(field, value);
    };

    const handleCreateSqliteFile = async () => {
        const actionId = beginFormAction();
        if (actionId === null) return;

        setIsCreatingSqliteFile(true);
        setStatus('idle');
        setMessage('');
        setTestResult(null);
        try {
            const path = await save({
                title: t('connections.newSqliteDatabase.dialogTitle'),
                defaultPath: 'database.db',
                filters: [
                    {
                        name: t('connections.newSqliteDatabase.fileType'),
                        extensions: ['db', 'sqlite', 'sqlite3'],
                    },
                ],
            });
            if (!path || activeActionRef.current !== actionId) return;

            const createdPath = await client.call('create_sqlite_file', {path});
            if (activeActionRef.current !== actionId) return;
            updateField('database', createdPath);
        } catch (error) {
            if (activeActionRef.current !== actionId) return;
            setStatus('error');
            setMessage(`${t('connections.newSqliteDatabase.error')}: ${toErrorMessage(error)}`);
            setTestResult('error');
        } finally {
            if (activeActionRef.current === actionId) {
                setIsCreatingSqliteFile(false);
            }
            finishFormAction(actionId);
        }
    };

    const loadDatabases = async (
        overrides?: Partial<ConnectionParams>,
        shouldApply: () => boolean = () => true,
    ) => {
        const effectiveDriver = overrides?.driver ?? driver;
        const targetDriver = drivers.find((d) => d.id === effectiveDriver);

        if (
            targetDriver?.capabilities?.file_based === true ||
            targetDriver?.capabilities?.folder_based === true
        ) {
            return;
        }

        setLoadingDatabases(true);
        setDatabaseLoadError(null);
        try {
            const merged: Partial<ConnectionParams> = {
                ...formData,
                ...overrides,
                driver: effectiveDriver,
            };
            const effectiveCanUseSocket = isSocketEligible(targetDriver?.capabilities, merged);
            const effectiveSocketMode =
                effectiveCanUseSocket && merged.unix_socket_path !== undefined;

            const listParamsBase: Partial<ConnectionParams> = {
                ...merged,
                port: merged.port != null ? Number(merged.port) : undefined,
            };
            if (!effectiveSocketMode) {
                delete listParamsBase.unix_socket_path;
            }
            const listParams: Partial<ConnectionParams> = {
                ...listParamsBase,
                k8s_port: resolveK8sPort(listParamsBase),
            };
            if (!localAdmin || !listParams.use_iam_auth || !listParams.iam_auto_generate_token) {
                delete listParams.iam_auto_generate_token;
                delete listParams.iam_aws_profile;
                delete listParams.iam_aws_region;
                delete listParams.iam_prompt_mfa;
            } else {
                listParams.iam_aws_profile = listParams.iam_aws_profile?.trim() || undefined;
                listParams.iam_aws_region = listParams.iam_aws_region?.trim() || undefined;
                if (!listParams.iam_prompt_mfa) {
                    delete listParams.iam_prompt_mfa;
                }
            }
            const databases = await client.call('list_databases', {
                request: {
                    params: {
                        ...listParams,
                        driver: effectiveDriver,
                        database: listParams.database ?? '',
                    },
                    connection_id: initialConnection?.id,
                    // Pending plugin secrets belong to the driver being edited; stored
                    // ones are resolved by the backend from `connection_id`.
                    plugin_secret_changes: effectiveDriver === driver ? pluginSecretChanges : {},
                },
            });
            if (!shouldApply()) return;
            setAvailableDatabases(databases);
            // Initialization restores the saved order. Reloads must preserve the
            // draft default and must not reselect databases the user removed.
            setSelectedDatabasesState((prev) => prev.filter((db) => databases.includes(db)));
        } catch (err) {
            if (!shouldApply()) return;
            const errorMsg =
                typeof err === 'string'
                    ? err
                    : err instanceof Error
                      ? err.message
                      : t('newConnection.failLoadDatabases');
            setDatabaseLoadError(errorMsg);
            setAvailableDatabases([]);
        } finally {
            if (shouldApply()) setLoadingDatabases(false);
        }
    };

    // ── init form on open ──
    useEffect(() => {
        if (!isOpen) {
            initSequenceRef.current += 1;
            return;
        }
        const initSequence = ++initSequenceRef.current;
        recoverySnapshotRef.current = null;
        const isCurrentInit = () => initSequenceRef.current === initSequence;
        queueMicrotask(() => {
            if (isCurrentInit()) setLoadingDatabases(false);
        });
        const init = async () => {
            // Reset common state first so it's always clean even if async calls below fail
            setStatus('idle');
            setMessage('');
            setTestResult(null);
            setActiveTab('general');
            setAvailableDatabases([]);
            setDatabaseLoadError(null);
            setPasswordDirty(false);
            setSshPasswordDirty(false);
            setCredentialFieldsHiddenState(false);
            setPluginSecretChanges({});
            setDbSearchQuery('');
            setConnectionString('');
            setConnectionStringError(null);
            setNameError(false);
            setDatabasesTabError(false);
            setPendingGroup(null);
            setInstallStatus('idle');
            setInstallError(undefined);
            setStep(initialConnection ? 'form' : 'catalogue');
            invalidateK8sDiscovery();
            invalidateK8sAsync('new-k8s-test');
            inlineK8sTestSequenceRef.current += 1;
            inlineK8sTestActiveRef.current = false;
            setK8sAutoPort(null);
            setK8sContexts([]);
            setK8sNamespaces([]);
            setK8sResources([]);
            setK8sDiscoveryErrors({contexts: null, namespaces: null, resources: null});
            setK8sPathActionError(null);
            setK8sSelectionError(null);

            if (initialConnection) {
                setName(initialConnection.name);
                setDriver(initialConnection.params.driver);
                setDetectJsonInTextColumns(initialConnection.detect_json_in_text_columns === true);
                setAppearance(initialConnection.appearance ?? {});
                setTagIds(initialConnection.tag_ids ?? []);
                setEnvironment(initialConnection.environment ?? '');
                const db = initialConnection.params.database;
                setSshMode(initialConnection.params.ssh_connection_id ? 'existing' : 'inline');
                let params = initialConnection.params;
                // Recovery displays the same destination checked by the save
                // precondition. Never silently switch to a newer destination.
                if (!promptForPassword) {
                    try {
                        const fullConn = await fetchConnectionWithCredentials(
                            client,
                            initialConnection.id,
                        );
                        if (fullConn?.params) params = fullConn.params;
                    } catch {
                        // Keep the redacted params. The backend retrieves stored secrets.
                    }
                }
                if (!isCurrentInit()) return;

                const isInlineK8s = !params.k8s_connection_id;
                const pathOptions: K8sCommandOptions = isInlineK8s
                    ? {
                          kubectl_path: params.k8s_kubectl_path,
                          kubeconfig_path: params.k8s_kubeconfig_path,
                      }
                    : {};
                const hasK8sPortOverride = params.k8s_port != null;
                const paramsForForm = isInlineK8s
                    ? params
                    : {
                          ...params,
                          k8s_kubectl_path: undefined,
                          k8s_kubeconfig_path: undefined,
                      };
                setK8sMode(isInlineK8s ? 'inline' : 'existing');
                initializeK8sPathOverrides(pathOptions);
                const editDriverForDb = drivers.find(
                    (d) => d.id === initialConnection.params.driver,
                );
                const editIsMultiDb = hasOptedIntoDatabaseSelection(
                    editDriverForDb?.capabilities,
                    db,
                );
                // Sync the schema-based opt-in checkbox to the saved connection's state.
                // hasOptedIntoDatabaseSelection returns true when db is an array or ""
                // (all-databases mode), false for a plain single-database string — so a
                // non-opted-in PG connection shows the Database field, and an opted-in
                // one shows the Databases tab.
                setOptedIntoSchemaMultiDb(editIsMultiDb);
                // The Databases-tab input of a plugin (hasDefaultDatabaseInput)
                // edits `formData.database`, so only a saved `default_database`
                // is loaded there, never the saved selection, which would be
                // saved back as the default. It is kept out of the rest of the
                // form, so Test Connection never sends a value the user has
                // since cleared.
                const hasDatabaseInput = hasDefaultDatabaseInput(editDriverForDb);
                const savedDefaultDatabase = hasDatabaseInput
                    ? (params.default_database ?? '')
                    : undefined;
                // The form edits one tunnel. An older connection can have several
                // enabled: keep the one the route selector shows (SSH, then
                // Kubernetes, then SSM), so no hidden one is validated or saved.
                const formParams = {
                    ...paramsForForm,
                    k8s_enabled: params.ssh_enabled ? false : params.k8s_enabled,
                    ssm_enabled:
                        params.ssh_enabled || params.k8s_enabled ? false : params.ssm_enabled,
                    ...(promptForPassword ? {save_in_keychain: true} : {}),
                    default_database: undefined,
                    ...(savedDefaultDatabase !== undefined ? {database: savedDefaultDatabase} : {}),
                };
                if (Array.isArray(db)) {
                    setSelectedDatabasesState(db);
                    setLoadAllDatabases(false);
                    setFormData({...formParams, database: savedDefaultDatabase ?? db[0] ?? ''});
                } else if (editIsMultiDb && typeof db === 'string' && db.trim()) {
                    // A saved single database on a multi-db driver is an explicit
                    // one-element selection.
                    setSelectedDatabasesState([db]);
                    setLoadAllDatabases(false);
                    setFormData({...formParams});
                } else {
                    setSelectedDatabasesState([]);
                    // Empty database on a multi-db driver = "all databases" mode.
                    setLoadAllDatabases(editIsMultiDb);
                    setFormData({...formParams});
                }

                // Kubernetes through SSH: the form's route is not set up yet, so
                // hand the saved one to the first discovery calls.
                let discoveryOptions: K8sCommandOptions | null = pathOptions;
                if (params.k8s_enabled && isInlineK8s && params.k8s_ssh_mode) {
                    const generation = k8sDiscoveryGenerationRef.current;
                    const profiles = await loadSshConnections(client);
                    if (!isCurrentInit()) return;
                    // The user changed the route while the profiles loaded.
                    if (generation !== k8sDiscoveryGenerationRef.current) {
                        discoveryOptions = null;
                    }
                    const profile = profiles.find((conn) => conn.id === params.ssh_connection_id);
                    discoveryOptions =
                        profile && discoveryOptions
                            ? {
                                  ...pathOptions,
                                  ssh: {
                                      mode: params.k8s_ssh_mode,
                                      ssh: sshProfileRequest({
                                          ...profile,
                                          user: params.ssh_user?.trim() || profile.user,
                                      }),
                                  },
                              }
                            : null;
                }
                if (params.k8s_enabled && isInlineK8s && discoveryOptions) {
                    const pathOptions = discoveryOptions;
                    void loadK8sContextsList(pathOptions);
                    if (params.k8s_context) {
                        void loadK8sNamespacesList(params.k8s_context, pathOptions);
                    }
                    if (params.k8s_context && params.k8s_namespace && params.k8s_resource_type) {
                        void loadK8sResourcesList(
                            params.k8s_context,
                            params.k8s_namespace,
                            params.k8s_resource_type,
                            pathOptions,
                        );
                    }
                    if (
                        !hasK8sPortOverride &&
                        params.k8s_context &&
                        params.k8s_namespace &&
                        params.k8s_resource_type === 'service' &&
                        params.k8s_resource_name
                    ) {
                        void loadK8sResourcePorts(
                            params.k8s_context,
                            params.k8s_namespace,
                            params.k8s_resource_type,
                            params.k8s_resource_name,
                            pathOptions,
                        );
                    }
                }

                // Auto-load available databases when editing a multi-db connection
                // with an explicit selection. Skipped in "all databases" mode (no
                // picker to fill, and the fetch can spawn tunnels) and when AWS RDS
                // IAM MFA prompting is enabled (opening the editor must not trigger
                // an MFA dialog).
                const editHasExplicitSelection =
                    Array.isArray(db) || (typeof db === 'string' && db.trim() !== '');
                const editRequiresIamMfa =
                    params.use_iam_auth === true &&
                    params.iam_auto_generate_token === true &&
                    params.iam_prompt_mfa === true;
                if (editIsMultiDb && editHasExplicitSelection && !editRequiresIamMfa) {
                    void loadDatabases(
                        {
                            ...params,
                            k8s_enabled: formParams.k8s_enabled,
                            ssm_enabled: formParams.ssm_enabled,
                        },
                        isCurrentInit,
                    );
                }
                if (params.credential_profile_id) {
                    setFormData((previous) => ({
                        ...previous,
                        credential_profile_id: params.credential_profile_id,
                        password: '',
                    }));
                }
            } else {
                setName('');
                setDriver('mysql');
                setFormData({
                    host: 'localhost',
                    port: 3306,
                    username: '',
                    database: '',
                    ssh_enabled: false,
                    ssh_port: 22,
                    k8s_enabled: false,
                    ssm_enabled: false,
                    save_in_keychain: true,
                });
                setSelectedDatabasesState([]);
                setLoadAllDatabases(true);
                setOptedIntoSchemaMultiDb(false);
                setSshMode('existing');
                setK8sMode('existing');
                resetK8sPathOverrides();
                setDetectJsonInTextColumns(false);
                setAppearance({});
                setTagIds([]);
                setEnvironment('');
            }

            const nextSshConnections = await loadSshConnections(client);
            if (!isCurrentInit()) return;
            setSshConnections(nextSshConnections);

            if (localAdmin) {
                const nextCredentialProfiles = await loadCredentialProfiles(client);
                if (!isCurrentInit()) return;
                setCredentialProfiles(nextCredentialProfiles);
            } else {
                setCredentialProfiles([]);
            }

            const nextK8sConnections = await loadK8sConnections(client);
            if (!isCurrentInit()) return;
            setK8sConnections(nextK8sConnections);
        };
        void init();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isOpen, initialConnection, localAdmin, client, promptForPassword]);

    const handleDriverChange = (newDriver: string) => {
        const newDriverManifest = drivers.find((d) => d.id === newDriver);
        setDriver(newDriver);
        setCredentialFieldsHiddenState(false);
        setPluginSecretChanges({});
        setFormData({
            driver: newDriver,
            host: '',
            port: newDriverManifest?.default_port ?? undefined,
            username: newDriverManifest?.default_username ?? '',
            password: '',
            database: '',
            ssl_mode: '',
            ssh_enabled: false,
            credential_profile_id: undefined,
            ssh_connection_id: undefined,
            ssh_host: undefined,
            ssh_port: 22,
            ssh_user: undefined,
            ssh_password: undefined,
            ssh_key_file: undefined,
            ssh_key_passphrase: undefined,
            save_in_keychain: true,
            k8s_enabled: false,
            k8s_connection_id: undefined,
            k8s_context: undefined,
            k8s_namespace: undefined,
            k8s_resource_type: undefined,
            k8s_resource_name: undefined,
            k8s_port: undefined,
            k8s_kubectl_path: undefined,
            k8s_kubeconfig_path: undefined,
            ssm_enabled: false,
            ssm_target: undefined,
            ssm_profile: undefined,
            ssm_region: undefined,
            use_iam_auth: false,
            iam_auto_generate_token: false,
            iam_aws_profile: undefined,
            iam_aws_region: undefined,
            iam_prompt_mfa: false,
            pooler_mode: undefined,
        });
        invalidateK8sDiscovery();
        invalidateInlineK8sTest();
        resetK8sPathOverrides();
        setK8sAutoPort(null);
        setK8sContexts([]);
        setK8sNamespaces([]);
        setK8sResources([]);
        setK8sDiscoveryErrors({contexts: null, namespaces: null, resources: null});
        setK8sPathActionError(null);
        setK8sSelectionError(null);
        setSelectedDatabasesState([]);
        setLoadAllDatabases(true);
        setOptedIntoSchemaMultiDb(false);
        setDbSearchQuery('');
        setAvailableDatabases([]);
        setDatabaseLoadError(null);
        setStatus('idle');
        setMessage('');
        setErrorFeedback(null);
        setTestLog([]);
        setIsDiagnosticsOpen(false);
        testProgressIdRef.current = null;
        invalidateSshTest();
        setActiveTab('general');
        setConnectionString('');
        setConnectionStringError(null);
        setNameError(false);
        setDatabasesTabError(false);
        setInstallStatus('idle');
        setInstallError(undefined);
    };

    const goToForm = (d: CatalogueDriver) => {
        handleDriverChange(d.slug);
        setPendingGroup(null);
        setStep('form');
        // Picking an already-installed external driver from the catalogue is an
        // explicit intent to use it — activate it so the form resolves it instead of
        // falling back to a built-in. (Not-installed drivers route through the
        // InstallGate, which activates on install.)
        if (
            !d.isBuiltin &&
            d.installed &&
            settings.activeExternalDrivers != null &&
            !settings.activeExternalDrivers.includes(d.slug)
        ) {
            void updateSetting(
                'activeExternalDrivers',
                withEnabledExternalDriver(settings.activeExternalDrivers, allDrivers, d.slug),
            );
        }
    };

    const handleEngineSelect = (group: EngineGroup) => {
        const sel = resolveEngineSelection(group);
        if (sel.mode === 'pick-driver') {
            setPendingGroup(group);
        } else if (sel.driver) {
            // not-installed drivers are routed to the InstallGate by the form-step render; proceed either way
            goToForm(sel.driver);
        }
    };

    const testConnection = async () => {
        if (hasPluginSetup) return false;
        if (step === 'catalogue') return false;
        if (installStatus === 'installing') return false;
        if (activeDriverNotInstalled && activeCatalogueDriver) {
            const ok = await installDriver(
                activeCatalogueDriver.slug,
                activeCatalogueDriver.latestVersion,
            );
            if (!ok) return false; // banner shows the error; do not proceed
        }

        const preflight = await preflightFormAction();
        if (!preflight) return false;
        const {actionId, startingSnapshot, inlinePaths} = preflight;

        try {
            if (!validateInlineK8sSelection()) return false;
            if (!validateInlineSshSelection()) return false;
            if (!validateInlineSsmSelection()) return false;
            if (!validateDockerSelection()) return false;

            const usesK8s = formData.k8s_enabled === true;
            const k8sTestSequence = usesK8s ? ++inlineK8sTestSequenceRef.current : undefined;
            inlineK8sTestActiveRef.current = usesK8s;

            setStatus('testing');
            setMessage('');
            setErrorFeedback(null);
            setTestResult(null);
            setTestLog([]);
            setIsDiagnosticsOpen(false);
            const progressId = crypto.randomUUID();
            testProgressIdRef.current = progressId;
            let unlistenProgress: (() => void) | null = null;
            try {
                unlistenProgress = await client.subscribe('connection-test-progress', (payload) => {
                    if (payload.id !== testProgressIdRef.current) return;
                    const entry: ConnectionTestLogEntry = {
                        step: payload.step,
                        status: payload.status,
                        detail: payload.detail ?? null,
                        timestamp: Date.now(),
                    };
                    setTestLog((previous) => [...previous, entry]);
                });
                const testParamsBase: Partial<ConnectionParams> = {
                    driver,
                    ...formData,
                    unix_socket_path: socketMode ? formData.unix_socket_path : undefined,
                    port: formData.port != null ? Number(formData.port) : undefined,
                    k8s_port: effectiveK8sPort,
                    database: isOptedInMultiDb
                        ? loadAllDatabases
                            ? defaultDatabase
                            : (selectedDatabasesState[0] ??
                              (typeof formData.database === 'string' ? formData.database : ''))
                        : isLocalPathDriver
                          ? (normalizeLocalDatabasePath(
                                typeof formData.database === 'string' ||
                                    Array.isArray(formData.database)
                                    ? formData.database
                                    : undefined,
                            ) ?? '')
                          : formData.database,
                };
                if (!socketMode) {
                    delete testParamsBase.unix_socket_path;
                }
                delete testParamsBase.mcp_skip_read_only_transaction;
                const testParams = stripInlineSecretsForCredentialProfile(
                    withoutBlankSslMode(
                        withInlineK8sPaths(testParamsBase, inlinePaths.options),
                    ) as ConnectionParams,
                );
                if (
                    !localAdmin ||
                    !testParams.use_iam_auth ||
                    !testParams.iam_auto_generate_token
                ) {
                    delete testParams.iam_auto_generate_token;
                    delete testParams.iam_aws_profile;
                    delete testParams.iam_aws_region;
                    delete testParams.iam_prompt_mfa;
                } else {
                    testParams.iam_aws_profile = testParams.iam_aws_profile?.trim() || undefined;
                    testParams.iam_aws_region = testParams.iam_aws_region?.trim() || undefined;
                    if (!testParams.iam_prompt_mfa) {
                        delete testParams.iam_prompt_mfa;
                    }
                }
                const invokeTest = () =>
                    client.call('test_connection', {
                        request: {
                            params: {
                                ...testParams,
                                driver: testParams.driver ?? driver,
                                database: testParams.database ?? '',
                            },
                            connection_id: initialConnection?.id,
                            progress_id: progressId,
                            plugin_secret_changes: pluginSecretChanges,
                        },
                    });

                let result: string;
                if (usesK8s) {
                    const latestResult = await runK8sAsync('new-k8s-test', invokeTest);
                    if (latestResult.status === 'stale') return false;
                    if (latestResult.status === 'error') throw latestResult.error;
                    result = latestResult.value;
                } else {
                    result = await invokeTest();
                }

                if (
                    activeActionRef.current !== actionId ||
                    actionSnapshotRef.current !== startingSnapshot
                ) {
                    if (activeActionRef.current === actionId) {
                        inlineK8sTestActiveRef.current = false;
                        setStatus('idle');
                        setMessage('');
                        setErrorFeedback(null);
                        setTestResult(null);
                    }
                    return false;
                }
                setStatus('success');
                setMessage(result);
                setTestResult('success');
                setTimeout(() => {
                    if (
                        k8sTestSequence !== undefined &&
                        inlineK8sTestSequenceRef.current !== k8sTestSequence
                    ) {
                        return;
                    }
                    inlineK8sTestActiveRef.current = false;
                    setTestResult(null);
                    setStatus('idle');
                    setMessage('');
                }, 3000);
                return true;
            } catch (err) {
                if (
                    activeActionRef.current !== actionId ||
                    actionSnapshotRef.current !== startingSnapshot
                ) {
                    if (activeActionRef.current === actionId) {
                        inlineK8sTestActiveRef.current = false;
                        setStatus('idle');
                        setMessage('');
                        setErrorFeedback(null);
                        setTestResult(null);
                    }
                    return false;
                }
                setStatus('error');
                const classified = classifyConnectionError(toErrorMessage(err), {
                    sshEnabled: formData.ssh_enabled === true,
                    ssmEnabled: formData.ssm_enabled === true,
                });
                setMessage('');
                setErrorFeedback(classified);
                setTestResult('error');
                if (classified.kind.startsWith('ssh')) {
                    setSshTabError(true);
                }
                setIsDiagnosticsOpen(true);
                // The error stays visible until the user acts again: no auto-reset
                // racing against read time.
                inlineK8sTestActiveRef.current = false;
                return false;
            } finally {
                // The failing step's event can be delivered after the invoke
                // rejects — keep the subscription alive briefly so the log gets its
                // closing entry. Cancel/new-test invalidate the id, so late events
                // for a superseded run are filtered out regardless.
                const unlisten = unlistenProgress;
                if (unlisten) {
                    setTimeout(unlisten, 1000);
                }
            }
        } finally {
            finishFormAction(actionId);
        }
    };

    // Abandons the in-flight test: the invoke keeps running in the backend but
    // its result and any late progress events are discarded.
    const cancelTest = () => {
        if (activeActionRef.current === null || status !== 'testing') return;
        testProgressIdRef.current = null;
        activeActionRef.current = null;
        setIsActionPending(false);
        inlineK8sTestActiveRef.current = false;
        setStatus('idle');
        setMessage('');
        setTestResult(null);
        setTestLog((previous) => [
            ...previous,
            {
                step: 'cancelled',
                status: 'cancelled',
                detail: null,
                timestamp: Date.now(),
            },
        ]);
        // Show what the test had done up to the interruption.
        setIsDiagnosticsOpen(true);
    };

    // Last progress entry, shown live next to the Test button while testing.
    const liveTestStep = testLog.length > 0 ? testLog[testLog.length - 1] : null;

    const saveConnection = async () => {
        if (isNewPluginSetup) return;
        if (step === 'catalogue') return;
        if (installStatus === 'installing') return;
        if (promptForPassword && !formData.credential_profile_id && !formData.password?.trim()) {
            setStatus('error');
            setMessage(t('credentialProfiles.errors.passwordRequired'));
            setTestResult('error');
            return;
        }
        if (activeDriverNotInstalled && activeCatalogueDriver) {
            const ok = await installDriver(
                activeCatalogueDriver.slug,
                activeCatalogueDriver.latestVersion,
            );
            if (!ok) return; // banner shows the error; do not proceed
        }

        const preflight = await preflightFormAction();
        if (!preflight) return;
        const {actionId, startingSnapshot, inlinePaths} = preflight;

        try {
            invalidateK8sAsync('new-k8s-test');
            inlineK8sTestSequenceRef.current += 1;
            inlineK8sTestActiveRef.current = false;
            setErrorFeedback(null);
            setTestLog([]);
            setIsDiagnosticsOpen(false);

            if (!name.trim()) {
                setStatus('error');
                setMessage(t('newConnection.nameRequired'));
                setTestResult('error');
                setNameError(true);
                nameInputRef.current?.focus();
                return;
            }
            // The URI embeds credentials, so it may only leave this modal if it can
            // go to the OS keychain. Fail loudly instead of persisting it in plaintext.
            if (!hasPluginSetup && hasConnectionUri && !formData.save_in_keychain) {
                setStatus('error');
                setMessage(t('newConnection.connectionUriRequiresKeychain'));
                setTestResult('error');
                return;
            }
            if (!hasPluginSetup && isUriPassthrough && !hasConnectionUri) {
                setStatus('error');
                setMessage(t('newConnection.connectionUriRequired'));
                setTestResult('error');
                return;
            }
            if (!hasPluginSetup && isOptedInMultiDb) {
                if (!loadAllDatabases && selectedDatabasesState.length === 0) {
                    setStatus('error');
                    setMessage(t('newConnection.noDatabasesSelected'));
                    setTestResult('error');
                    setActiveTab('databases');
                    setDatabasesTabError(true);
                    return;
                }
            } else if (
                !hasPluginSetup &&
                !noConnectionRequired &&
                !singleDatabase &&
                !databaseField?.hidden &&
                !hasConnectionUri &&
                (!formData.database ||
                    (typeof formData.database === 'string' && !formData.database.trim()))
            ) {
                setStatus('error');
                setMessage(t('newConnection.dbNameRequired'));
                setTestResult('error');
                return;
            }
            if (!hasPluginSetup) {
                if (!validateInlineK8sSelection()) return;
                if (!validateInlineSshSelection()) return;
                if (!validateInlineSsmSelection()) return;
                if (!validateDockerSelection()) return;
            }

            const paramsBase: Partial<ConnectionParams> = hasPluginSetup
                ? {
                      // Metadata edits preserve the saved binding without round-tripping
                      // credentials from the hidden standard connection form.
                      ...initialConnection?.params,
                      driver,
                      mcp_approval_mode: formData.mcp_approval_mode,
                      transaction_mode: formData.transaction_mode,
                      // Initialization projects multi-database selections into UI state;
                      // provider metadata edits must keep the original binding intact.
                      database: initialConnection?.params.database ?? formData.database,
                  }
                : {
                      driver,
                      ...formData,
                      unix_socket_path: socketMode ? formData.unix_socket_path : undefined,
                      port: formData.port != null ? Number(formData.port) : undefined,
                      k8s_port: effectiveK8sPort,
                      database: isOptedInMultiDb
                          ? loadAllDatabases
                              ? // "All databases" mode: persisted as an empty database so the
                                // list is fetched from the server on every connect.
                                ''
                              : // A single database selected via the Databases tab collapses to
                                // a plain string for flat multi-db drivers (MySQL), matching
                                // how they've always persisted a one-element selection. A
                                // schema-based multi-db driver (PostgreSQL) must NOT collapse:
                                // a plain string there is indistinguishable from the
                                // traditional single-database mode it already had before this
                                // feature existed, so it always keeps the array shape as the
                                // opt-in signal — see hasOptedIntoDatabaseSelection.
                                isFlatMultiDbDriver && selectedDatabasesState.length === 1
                                ? selectedDatabasesState[0]
                                : selectedDatabasesState
                          : singleDatabase
                            ? typeof formData.database === 'string' && formData.database.trim()
                                ? formData.database
                                : driver
                            : isLocalPathDriver
                              ? (normalizeLocalDatabasePath(
                                    typeof formData.database === 'string' ||
                                        Array.isArray(formData.database)
                                        ? formData.database
                                        : undefined,
                                ) ?? formData.database)
                              : formData.database,
                      // Persist the generic driver's optional default; provider edits retain their saved binding above.
                      default_database: defaultDatabase || undefined,
                  };
            if (!hasPluginSetup && !socketMode) {
                delete paramsBase.unix_socket_path;
            }
            let params = (
                hasPluginSetup
                    ? paramsBase
                    : withoutBlankSslMode(withInlineK8sPaths(paramsBase, inlinePaths.options))
            ) as ConnectionParams;

            if (!localAdmin) {
                delete params.mcp_approval_mode;
                delete params.mcp_skip_read_only_transaction;
                delete params.iam_auto_generate_token;
                delete params.iam_aws_profile;
                delete params.iam_aws_region;
                delete params.iam_prompt_mfa;
            } else if (!params.use_iam_auth || !params.iam_auto_generate_token) {
                // Send explicit `false` so the backend clears any previously
                // saved IAM CLI config under lock (while `undefined` from a
                // non-admin preserves it).
                params.iam_auto_generate_token = false;
                delete params.iam_aws_profile;
                delete params.iam_aws_region;
                delete params.iam_prompt_mfa;
            } else {
                params.iam_aws_profile = params.iam_aws_profile?.trim() || undefined;
                params.iam_aws_region = params.iam_aws_region?.trim() || undefined;
                if (!params.iam_prompt_mfa) {
                    delete params.iam_prompt_mfa;
                }
            }

            const saveAsRollbackState: SaveAsCredentialProfileRollbackState = {
                createdProfileId: undefined,
                connectionPersistenceCommitted: false,
                persistenceOutcomeUncertain: false,
            };
            if (pendingSaveAsProfileName) {
                if (formData.use_iam_auth === true) {
                    setStatus('error');
                    setMessage(t('newConnection.saveAsProfileIamUnsupported'));
                    setTestResult('error');
                    return;
                }
                const pendingValidation = validateCredentialProfileForm(
                    {
                        name: pendingSaveAsProfileName,
                        username: formData.username,
                        password: formData.password,
                    },
                    {requirePassword: true, profiles: credentialProfiles},
                );
                if (!pendingValidation.isValid) {
                    setStatus('error');
                    setMessage(t(pendingValidation.errorKey!));
                    setTestResult('error');
                    return;
                }
            }

            params = stripInlineSecretsForCredentialProfile(params);
            if (!isCredentialProfileLinked(params)) {
                delete params.credential_profile_id;
            }
            if (params.read_only && !supportsReadOnlyQueries(activeDriver?.capabilities)) {
                setStatus('error');
                setMessage(t('readOnly.unsupported'));
                setTestResult('error');
                return;
            }
            // Only drivers with capabilities.query_timeout honour the field;
            // drop a stale value so a plugin connection can't save a no-op.
            if (!showsQueryTimeout) {
                delete params.query_timeout_secs;
            }
            const appearancePayload =
                appearance.icon || appearance.accentColor ? appearance : undefined;
            const finalImagePath = appearance.icon?.type === 'image' ? appearance.icon.path : null;
            const uploadedPathsForAction = [...uploadedPathsRef.current];
            const originalImagePathForAction = originalImagePath.current;

            if (
                activeActionRef.current !== actionId ||
                actionSnapshotRef.current !== startingSnapshot
            ) {
                return;
            }
            persistenceActionRef.current = actionId;
            setIsPersistencePending(true);
            setStatus('saving');
            setMessage('');
            setErrorFeedback(null);
            setTestResult(null);
            try {
                if (pendingSaveAsProfileName) {
                    const created = await createCredentialProfile(
                        pendingSaveAsProfileName,
                        formData.username ?? '',
                        formData.password ?? '',
                        client,
                    );
                    saveAsRollbackState.createdProfileId = created.id;
                    params.credential_profile_id = created.id;
                    params.username = created.username;
                    params = stripInlineSecretsForCredentialProfile(params);
                    await loadCredentialProfilesList();
                }

                let savedConnectionId: string;
                let persistedInKeychain = params.save_in_keychain;
                try {
                    if (initialConnection) {
                        // An omitted password means "keep the stored one". While a plugin
                        // hides the login inputs the empty password is deliberate: it is
                        // sent as-is so the backend drops the keychain entry too.
                        if (
                            !params.credential_profile_id &&
                            !params.password?.trim() &&
                            !credentialFieldsHidden
                        ) {
                            delete params.password;
                        }
                        if (!params.ssh_password?.trim()) delete params.ssh_password;
                        const updated = await client.call('update_connection', {
                            id: initialConnection.id,
                            ...(promptForPassword
                                ? {
                                      expectedConnection:
                                          recoverySnapshotRef.current ?? initialConnection,
                                  }
                                : {}),
                            name,
                            params,
                            pluginSecretChanges,
                            detectJsonInTextColumns: detectJsonInTextColumns ? true : null,
                            environment: environment || null,
                        });
                        persistedInKeychain = updated?.params?.save_in_keychain;
                        savedConnectionId = initialConnection.id;
                        saveAsRollbackState.connectionPersistenceCommitted = true;
                        if (promptForPassword) recoverySnapshotRef.current = updated;
                        await client.call('set_connection_appearance', {
                            id: initialConnection.id,
                            appearance: appearancePayload,
                        });
                        if (promptForPassword) {
                            recoverySnapshotRef.current = {
                                ...updated,
                                appearance: appearancePayload,
                            };
                        }
                    } else {
                        const saved = await client.call('save_connection', {
                            name,
                            params,
                            pluginSecretChanges,
                            detectJsonInTextColumns: detectJsonInTextColumns ? true : null,
                            environment: environment || null,
                        });
                        if (!saved?.id?.trim()) {
                            saveAsRollbackState.persistenceOutcomeUncertain = true;
                            throw new Error('Connection save returned no id');
                        }
                        persistedInKeychain = saved.params?.save_in_keychain;
                        savedConnectionId = saved.id;
                        saveAsRollbackState.connectionPersistenceCommitted = true;
                        if (appearancePayload) {
                            await client.call('set_connection_appearance', {
                                id: saved.id,
                                appearance: appearancePayload,
                            });
                        }
                    }
                } catch (persistErr) {
                    applySaveAsPersistenceErrorToRollbackState(saveAsRollbackState, persistErr);
                    throw persistErr;
                }

                await client.call('set_connection_tags', {
                    connectionId: savedConnectionId,
                    tagIds,
                });

                if (
                    activeActionRef.current !== actionId ||
                    actionSnapshotRef.current !== startingSnapshot
                ) {
                    if (activeActionRef.current === actionId) {
                        setStatus('idle');
                        setMessage('');
                        setErrorFeedback(null);
                        setTestResult(null);
                    }
                    return;
                }

                if (params.save_in_keychain && persistedInKeychain === false) {
                    showAlert(t('newConnection.secretsStoredInPlainText'), {
                        kind: 'warning',
                    });
                }

                if (onSave) onSave();
                wasSavedRef.current = true;
                setPendingSaveAsProfileName(undefined);
                saveAsRollbackState.createdProfileId = undefined;

                // Delete only paths owned by this save attempt. Paths uploaded by a
                // superseding session remain tracked for that session's own cleanup.
                const toDelete = uploadedPathsForAction.filter((path) => path !== finalImagePath);
                if (
                    originalImagePathForAction &&
                    originalImagePathForAction !== finalImagePath &&
                    !toDelete.includes(originalImagePathForAction)
                ) {
                    toDelete.push(originalImagePathForAction);
                }
                await Promise.all(
                    toDelete.map((path) =>
                        client.call('delete_connection_icon', {relativePath: path}).catch(() => {}),
                    ),
                );
                const handledUploads = new Set(uploadedPathsForAction);
                uploadedPathsRef.current = uploadedPathsRef.current.filter(
                    (path) => !handledUploads.has(path),
                );

                persistenceActionRef.current = null;
                setIsPersistencePending(false);
                handleClose();
            } catch (err) {
                if (
                    promptForPassword &&
                    saveAsRollbackState.connectionPersistenceCommitted &&
                    saveAsRollbackState.createdProfileId
                ) {
                    // The profile is already linked. A retry must reuse it.
                    const profileId = saveAsRollbackState.createdProfileId;
                    setPendingSaveAsProfileName(undefined);
                    setFormData((previous) => ({
                        ...previous,
                        credential_profile_id: profileId,
                        password: '',
                    }));
                }
                if (shouldRollbackSaveAsCredentialProfile(saveAsRollbackState)) {
                    await deleteCredentialProfile(
                        saveAsRollbackState.createdProfileId!,
                        client,
                    ).catch(() => {});
                }
                if (
                    activeActionRef.current === actionId &&
                    actionSnapshotRef.current === startingSnapshot
                ) {
                    setStatus('error');
                    const classified = classifyConnectionError(toErrorMessage(err), {
                        sshEnabled: formData.ssh_enabled === true,
                        ssmEnabled: formData.ssm_enabled === true,
                    });
                    setMessage('');
                    setErrorFeedback(
                        classified.kind === 'unknown'
                            ? {...classified, summaryKey: 'newConnection.failSave'}
                            : classified,
                    );
                    setTestResult('error');
                    if (classified.kind.startsWith('ssh')) {
                        setSshTabError(true);
                    }
                    setIsDiagnosticsOpen(true);
                } else if (activeActionRef.current === actionId) {
                    setStatus('idle');
                    setMessage('');
                    setErrorFeedback(null);
                    setTestResult(null);
                }
            }
        } finally {
            if (persistenceActionRef.current === actionId) {
                persistenceActionRef.current = null;
                setIsPersistencePending(false);
            }
            finishFormAction(actionId);
        }
    };

    // ── connection string import ──
    const handleConnectionStringChange = (value: string) => {
        setConnectionString(value);
        setConnectionStringError(null);

        if (!value.trim()) {
            setFormData((prev) => ({
                ...prev,
                connection_uri: undefined,
                connection_uri_in_keychain: false,
            }));
            return;
        }

        const parserDrivers = drivers.map((item) => ({
            id: item.id,
            capabilities: item.capabilities,
        }));

        const result = parseConnectionString(value, parserDrivers);
        if (result.success) {
            const parsed = toConnectionParams(result.params);
            const newDriver = parsed.driver || driver;
            const parsedDriver = drivers.find((item) => item.id === newDriver);
            const parsedIsMultiDb = hasOptedIntoDatabaseSelection(
                parsedDriver?.capabilities,
                parsed.database ?? '',
            );

            const driverChanged = newDriver !== driver;
            // The socket field is hidden on Windows (unless the SSH server dials it)
            // or when a TCP-only tunnel (K8s, SSM) is active, so an imported path
            // would be saved with no way to see or fix it.
            const socketFieldAvailable = isSocketEligible(parsedDriver?.capabilities, formData);
            const parsedFields: Partial<ConnectionParams> = {
                driver: newDriver,
                host: parsed.host || 'localhost',
                port: parsed.port,
                // Keep the user's TLS mode if the URL does not specify one.
                // A driver switch must not retain the prior driver's TLS mode.
                ...(parsed.ssl_mode !== undefined || driverChanged
                    ? {ssl_mode: parsed.ssl_mode ?? ''}
                    : {}),
                database: parsed.database || '',
                connection_uri: parsed.connection_uri,
                connection_uri_in_keychain: false,
                // `?socket=` switches the form to the socket endpoint; a string
                // without it goes back to host and port.
                unix_socket_path: socketFieldAvailable ? parsed.unix_socket_path : undefined,
            };

            const importingMysql =
                newDriver === 'mysql' ||
                newDriver === 'mariadb' ||
                parsedDriver?.capabilities?.sql_dialect === 'mysql';
            const tlsDisabled =
                parsed.ssl_mode !== undefined &&
                !['required', 'verify_ca', 'verify_identity'].includes(parsed.ssl_mode);
            // The MySQL cleartext login and IAM login require enforced TLS.
            if ((importingMysql && tlsDisabled) || (driverChanged && !importingMysql)) {
                parsedFields.enable_cleartext_plugin = false;
                parsedFields.use_iam_auth = false;
                parsedFields.iam_auto_generate_token = false;
                parsedFields.iam_prompt_mfa = false;
            }

            // Plugin-owned extra fields belong to the driver that produced them, so
            // an import that switches driver drops them like the catalogue does.
            if (driverChanged) {
                parsedFields.extra = undefined;
            }

            // While a plugin hides the host login inputs, an imported login would sit
            // in invisible fields and reach a driver that rejects it, so the
            // username/password of the string are ignored. A driver switch resets
            // that flag, so the login is applied as usual.
            if (driverChanged || !credentialFieldsHidden) {
                parsedFields.username = parsed.username || '';
                // A passthrough URI carries its own credentials, so the password field
                // is left untouched rather than blanked — writing "" here would
                // overwrite the password already stored for this connection.
                if (!parsed.connection_uri) {
                    parsedFields.password = parsed.password || '';
                }
            }

            if (parsedIsMultiDb) {
                // A URI without a database means "browse everything": switch to
                // all-databases mode instead of keeping whatever the form held before.
                if (parsed.database) {
                    setSelectedDatabasesState([parsed.database]);
                    setLoadAllDatabases(false);
                } else {
                    setSelectedDatabasesState([]);
                    setLoadAllDatabases(true);
                }
            }
            // Sync the schema-based opt-in checkbox to the parsed URI's inferred
            // state. A Postgres URI without a database (postgresql://host) means
            // "browse everything" → opt in; one with a database (postgresql://host/db)
            // means single-database → opt out. Use the PARSED driver's capability,
            // not the closure's activeDriver, since the import may have switched
            // drivers.
            if (isSchemaBasedMultiDbCapable(parsedDriver?.capabilities)) {
                setOptedIntoSchemaMultiDb(parsedIsMultiDb);
            }

            if (driverChanged) {
                setDriver(newDriver);
                setCredentialFieldsHiddenState(false);
                setPluginSecretChanges({});
            }

            setFormData((prev) => ({
                ...prev,
                ...parsedFields,
            }));

            // In all-databases mode there is no picker to fill, and the fetch can
            // spawn SSH/K8s tunnels — same reasoning as the edit-dialog init above.
            if (!parsedIsMultiDb || parsed.database) {
                void loadDatabases(parsedFields);
            }
        } else {
            setConnectionStringError(result.error);
        }
    };

    const handleClearConnectionString = () => {
        setConnectionString('');
        setConnectionStringError(null);
        // Drop the imported URI too, so clearing the field also clears the secret
        // instead of leaving a stale keychain entry behind.
        setFormData((prev) => ({
            ...prev,
            connection_uri: undefined,
            connection_uri_in_keychain: false,
        }));
    };

    // ── rendered general tab content ──
    const generalTabContent = (
        <div className="space-y-4">
            {/* API-based: no connection form needed — plugin may provide custom content via slot */}
            {noConnectionRequired ? (
                hasConnectionContentSlot ? (
                    <SlotAnchor
                        name="connection-modal.connection_content"
                        context={dbFieldSlotContext}
                    />
                ) : (
                    <div className="flex flex-col items-center justify-center gap-4 rounded-xl border border-dashed border-strong bg-base/40 px-6 py-10 text-center">
                        <span
                            className="flex h-12 w-12 items-center justify-center overflow-hidden rounded-xl shadow-sm"
                            style={{backgroundColor: `${driverAccent}1f`, color: driverAccent}}
                        >
                            {renderDriverGlyph(24)}
                        </span>
                        <div className="space-y-1">
                            <p className="text-sm font-medium text-primary">
                                {t('newConnection.noConnectionDetailsTitle', {
                                    defaultValue: 'No connection details needed',
                                })}
                            </p>
                            <p className="mx-auto max-w-sm text-xs leading-relaxed text-muted">
                                {t('newConnection.noConnectionDetailsBody', {
                                    driver: activeDriver?.name ?? driver,
                                    defaultValue:
                                        '{{driver}} connects without a host or port. Just give this connection a name and save it. Driver-specific options live in Settings → Plugins.',
                                })}
                            </p>
                        </div>
                    </div>
                )
            ) : activeDriver?.capabilities?.file_based === true ||
              activeDriver?.capabilities?.folder_based === true ? (
                <div className="flex flex-col gap-1">
                    <label className="text-[10px] uppercase font-semibold tracking-wider text-muted">
                        {activeDriver.capabilities.folder_based
                            ? t('newConnection.folderPath')
                            : t('newConnection.filePath')}
                    </label>
                    <div className="flex gap-2">
                        <input
                            type="text"
                            value={typeof formData.database === 'string' ? formData.database : ''}
                            onChange={(e) => updateField('database', e.target.value)}
                            onBlur={(e) => {
                                const cleaned = sanitizeLocalFilePath(e.target.value);
                                if (cleaned !== e.target.value) {
                                    updateField('database', cleaned);
                                }
                            }}
                            autoCorrect="off"
                            autoCapitalize="off"
                            autoComplete="off"
                            spellCheck={false}
                            className="flex-1 px-3 py-2 bg-base border border-strong rounded-md text-sm text-primary placeholder:text-muted placeholder:italic focus:border-focus focus:outline-none transition-colors"
                            placeholder={
                                activeDriver.capabilities.folder_based
                                    ? t('newConnection.folderPathPlaceholder')
                                    : t('newConnection.filePathPlaceholder')
                            }
                        />
                        <button
                            type="button"
                            onClick={async () => {
                                const selected = await open({
                                    multiple: false,
                                    directory: activeDriver.capabilities.folder_based,
                                });
                                if (selected) updateField('database', selected);
                            }}
                            className="px-3 py-2 bg-base hover:bg-surface-secondary border border-strong rounded-md text-muted hover:text-primary transition-colors"
                            title={
                                activeDriver.capabilities.folder_based
                                    ? t('newConnection.browseFolder')
                                    : t('newConnection.browseFile')
                            }
                        >
                            <FolderOpen size={15} />
                        </button>
                        {supportsInMemoryDatabase(activeDriver.capabilities) && (
                            <button
                                type="button"
                                onClick={() => updateField('database', IN_MEMORY_DATABASE)}
                                aria-pressed={formData.database === IN_MEMORY_DATABASE}
                                className={clsx(
                                    'flex items-center gap-1.5 px-3 py-2 border rounded-md text-sm font-medium transition-colors',
                                    formData.database === IN_MEMORY_DATABASE
                                        ? 'bg-accent-primary/10 border-accent-primary text-primary'
                                        : 'bg-base hover:bg-surface-secondary border-strong text-muted hover:text-primary',
                                )}
                                title={t('newConnection.inMemoryDatabaseHint')}
                            >
                                <MemoryStick size={15} />
                                {t('newConnection.inMemoryDatabase')}
                            </button>
                        )}
                        {driver === 'sqlite' && activeDriver.capabilities.file_based === true && (
                            <button
                                type="button"
                                onClick={() => void handleCreateSqliteFile()}
                                disabled={isActionPending}
                                className="flex items-center gap-1.5 px-3 py-2 bg-accent-primary hover:bg-accent-primary/90 disabled:opacity-50 text-inverse border border-accent-primary rounded-md text-sm font-medium transition-colors"
                                title={t('connections.newSqliteDatabase.dialogTitle')}
                            >
                                {isCreatingSqliteFile ? (
                                    <Loader2 size={15} className="animate-spin" />
                                ) : (
                                    <Plus size={15} />
                                )}
                                {t('newConnection.createSqliteFile')}
                            </button>
                        )}
                    </div>
                </div>
            ) : (
                <>
                    {connectionStringEnabled && (
                        <div className="flex flex-col gap-1">
                            <div className="flex items-center justify-between">
                                <label className="text-[10px] uppercase font-semibold tracking-wider text-muted">
                                    {t('newConnection.connectionString', {
                                        defaultValue: 'Connection String',
                                    })}
                                </label>
                                {connectionString && (
                                    <button
                                        type="button"
                                        onClick={handleClearConnectionString}
                                        className="text-xs text-muted hover:text-primary transition-colors"
                                    >
                                        {t('common.clear', {defaultValue: 'Clear'})}
                                    </button>
                                )}
                            </div>
                            <div className="flex gap-2">
                                <input
                                    type="text"
                                    value={connectionString}
                                    onChange={(e) => handleConnectionStringChange(e.target.value)}
                                    autoCorrect="off"
                                    autoCapitalize="off"
                                    autoComplete="off"
                                    spellCheck={false}
                                    className={clsx(
                                        'flex-1 px-3 py-2 bg-base border rounded-md text-sm text-primary placeholder:text-muted placeholder:italic focus:border-focus focus:outline-none transition-colors',
                                        connectionStringError
                                            ? 'border-accent-error'
                                            : 'border-strong',
                                    )}
                                    placeholder={
                                        hasStoredConnectionUri && !formData.connection_uri
                                            ? t('newConnection.connectionUriStored')
                                            : connectionStringPlaceholder
                                    }
                                />
                                {connectionString && !connectionStringError && (
                                    <div className="px-3 py-2 bg-accent-success/10 border border-accent-success/30 rounded-md text-accent-success flex items-center">
                                        <Check size={15} />
                                    </div>
                                )}
                            </div>
                            {connectionStringExamples.length > 0 && (
                                <>
                                    <Select
                                        ariaLabel={t('newConnection.connectionStringExample', {
                                            defaultValue: 'Connection string example',
                                        })}
                                        value={selectedConnectionStringExample?.value ?? null}
                                        options={connectionStringExamples.map(
                                            (example) => example.value,
                                        )}
                                        labels={Object.fromEntries(
                                            connectionStringExamples.map((example) => [
                                                example.value,
                                                example.label,
                                            ]),
                                        )}
                                        onChange={handleConnectionStringChange}
                                        placeholder={t(
                                            'newConnection.chooseConnectionStringExample',
                                            {
                                                defaultValue: 'Choose an example',
                                            },
                                        )}
                                        searchable={false}
                                    />
                                    {selectedConnectionStringExample?.description && (
                                        <p className="text-xs text-secondary">
                                            {selectedConnectionStringExample.description}
                                        </p>
                                    )}
                                </>
                            )}
                            {connectionStringError && (
                                <div className="flex items-center gap-1 text-xs text-accent-error mt-0.5">
                                    <AlertCircle size={11} /> {connectionStringError}
                                </div>
                            )}
                        </div>
                    )}

                    {/* DataGrip-style endpoint type selector. */}
                    {canUseSocket && (
                        <div
                            role="group"
                            aria-label={`${t('newConnection.host')} / ${t('newConnection.socketPath')}`}
                            className="grid grid-cols-2 gap-1 p-1 bg-base border border-strong rounded-md"
                        >
                            <button
                                type="button"
                                aria-pressed={!socketMode}
                                onClick={() => updateField('unix_socket_path', undefined)}
                                className={clsx(
                                    'px-3 py-1.5 rounded text-xs font-medium transition-colors',
                                    !socketMode
                                        ? 'bg-surface-secondary text-primary shadow-sm'
                                        : 'text-muted hover:text-secondary hover:bg-surface-secondary/50',
                                )}
                            >
                                {t('newConnection.host')} / {t('newConnection.port')}
                            </button>
                            <button
                                type="button"
                                aria-pressed={socketMode}
                                onClick={() =>
                                    updateField('unix_socket_path', socketPathPlaceholder)
                                }
                                className={clsx(
                                    'px-3 py-1.5 rounded text-xs font-medium transition-colors',
                                    socketMode
                                        ? 'bg-surface-secondary text-primary shadow-sm'
                                        : 'text-muted hover:text-secondary hover:bg-surface-secondary/50',
                                )}
                            >
                                {t('newConnection.socketPath')}
                            </button>
                        </div>
                    )}

                    {/* Unix socket instead of host:port: dialed locally (capability-gated)
                        or by the SSH server when the tunnel is enabled. */}
                    {socketMode && (
                        <div className="flex flex-col gap-1">
                            <FieldInput
                                label={t('newConnection.socketPath')}
                                value={formData.unix_socket_path}
                                onChange={(v) => updateField('unix_socket_path', v)}
                                placeholder={socketPathPlaceholder}
                            />
                            {socketPathIssue === 'notAbsolute' && (
                                <p className="text-[10px] text-accent-warning flex items-center gap-1 mt-0.5">
                                    <AlertCircle size={10} />{' '}
                                    {t('newConnection.socketPathNotAbsolute')}
                                </p>
                            )}
                            {socketPathIssue === 'looksLikeDirectory' && (
                                <p className="text-[10px] text-accent-warning flex items-center gap-1 mt-0.5">
                                    <AlertCircle size={10} />{' '}
                                    {t('newConnection.socketPathDirectory')}
                                </p>
                            )}
                            {!socketPathIssue && (
                                <p className="text-[10px] text-muted mt-0.5">
                                    {formData.ssh_enabled
                                        ? usesForwardSocket
                                            ? t('newConnection.socketPathForwardActive')
                                            : t('newConnection.socketPathForwardHint')
                                        : usesLocalSocket
                                          ? t('newConnection.socketPathActive')
                                          : t('newConnection.socketPathHint')}
                                </p>
                            )}
                        </div>
                    )}

                    {/* A Unix socket replaces the database host and port entirely. */}
                    {!isUriPassthrough &&
                        !socketMode &&
                        (!hostField?.hidden || !portField?.hidden) && (
                            <div
                                className={clsx(
                                    'grid gap-3',
                                    !hostField?.hidden && !portField?.hidden
                                        ? isPostgresDialect
                                            ? 'grid-cols-4'
                                            : 'grid-cols-3'
                                        : 'grid-cols-1',
                                )}
                            >
                                {!hostField?.hidden && (
                                    <FieldInput
                                        className={!portField?.hidden ? 'col-span-2' : undefined}
                                        label={hostField?.label ?? t('newConnection.host')}
                                        value={formData.host}
                                        onChange={(v) => updateField('host', v)}
                                        placeholder={hostField?.placeholder ?? 'localhost'}
                                    />
                                )}
                                {!portField?.hidden && (
                                    <FieldInput
                                        label={portField?.label ?? t('newConnection.port')}
                                        value={formData.port}
                                        onChange={(v) =>
                                            updateField('port', v === '' ? undefined : Number(v))
                                        }
                                        type="number"
                                        placeholder={
                                            portField?.placeholder ??
                                            (driver === 'mysql' ? '3306' : '5432')
                                        }
                                    />
                                )}
                            </div>
                        )}

                    {/* Plugin-owned extra connection fields (opaque `extra` map) */}
                    <SlotAnchor
                        name="connection-modal.extra_fields"
                        context={extraFieldsSlotContext}
                        className="flex flex-col gap-3"
                    />

                    {!credentialFieldsHidden && !isUriPassthrough && (
                        <CredentialProfileConnectionFields
                            profiles={credentialProfiles}
                            credentialProfileId={formData.credential_profile_id}
                            username={formData.username ?? ''}
                            password={formData.password ?? ''}
                            useIamAuth={formData.use_iam_auth === true}
                            onCredentialProfileChange={(next) => {
                                setPasswordDirty(false);
                                setFormData((previous) => {
                                    const merged = {...previous, ...next};
                                    if (next.credential_profile_id === undefined) {
                                        delete merged.credential_profile_id;
                                    }
                                    return merged;
                                });
                            }}
                            onManageProfiles={() => setIsCredentialProfilesModalOpen(true)}
                            canManageProfiles={localAdmin}
                            pendingSaveAsProfileName={pendingSaveAsProfileName}
                            onPendingSaveAsProfileNameChange={setPendingSaveAsProfileName}
                        />
                    )}

                    {/* User + Password (a plugin may hide them via the extra_fields
              slot or per field through its manifest `connection_fields`) */}
                    {!credentialFieldsHidden &&
                        (!passwordField?.hidden ||
                            (!isUriPassthrough && !usernameField?.hidden)) && (
                            <div
                                className={clsx(
                                    'grid gap-3',
                                    shouldShowDatabasePasswordField({
                                        credentialProfileId: formData.credential_profile_id,
                                        credentialFieldsHidden,
                                        passwordFieldHidden: passwordField?.hidden === true,
                                        useIamAuth: formData.use_iam_auth === true,
                                        iamAutoGenerateToken:
                                            driver === 'mysql' &&
                                            formData.iam_auto_generate_token === true,
                                    }) &&
                                        !isUriPassthrough &&
                                        !usernameField?.hidden
                                        ? 'grid-cols-2'
                                        : 'grid-cols-1',
                                )}
                            >
                                {!isUriPassthrough && !usernameField?.hidden && (
                                    <FieldInput
                                        label={usernameField?.label ?? t('newConnection.username')}
                                        value={formData.username}
                                        onChange={(v) => updateField('username', v)}
                                        readOnly={shouldLockUsernameToProfile({
                                            credentialProfileId: formData.credential_profile_id,
                                            credentialFieldsHidden,
                                        })}
                                        placeholder={
                                            usernameField?.placeholder ??
                                            t('newConnection.usernamePlaceholder')
                                        }
                                    />
                                )}
                                {shouldShowDatabasePasswordField({
                                    credentialProfileId: formData.credential_profile_id,
                                    credentialFieldsHidden,
                                    passwordFieldHidden: passwordField?.hidden === true,
                                    useIamAuth: formData.use_iam_auth === true,
                                    iamAutoGenerateToken:
                                        driver === 'mysql' &&
                                        formData.iam_auto_generate_token === true,
                                }) && (
                                    <FieldInput
                                        label={passwordField?.label ?? t('newConnection.password')}
                                        autoFocus={promptForPassword}
                                        value={formData.password}
                                        onChange={(v) => {
                                            setPasswordDirty(true);
                                            updateField('password', v);
                                        }}
                                        type="password"
                                        placeholder={
                                            initialConnection &&
                                            !promptForPassword &&
                                            !passwordDirty &&
                                            !formData.password &&
                                            !formData.credential_profile_id
                                                ? '••••••••'
                                                : (passwordField?.placeholder ??
                                                  t('newConnection.passwordPlaceholder'))
                                        }
                                    />
                                )}
                            </div>
                        )}

                    {promptForPassword && (
                        <p role="alert" className="text-sm text-accent-warning">
                            {t('connectionErrors.db-auth.summary')}.{' '}
                            {t('connectionErrors.db-auth.recovery')}
                        </p>
                    )}

                    {driver === 'mysql' &&
                        formData.use_iam_auth === true &&
                        formData.iam_auto_generate_token === true && (
                            <div className="flex items-center justify-between gap-3 rounded-lg border border-default bg-base/60 px-3 py-2 text-xs text-secondary">
                                <span>
                                    {formData.iam_prompt_mfa
                                        ? t('newConnection.iamAutoTokenActiveMfaHint')
                                        : t('newConnection.iamAutoTokenActiveHint')}
                                </span>
                                <button
                                    type="button"
                                    onClick={() => setActiveTab('ssl')}
                                    className="shrink-0 text-accent font-medium hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus rounded"
                                >
                                    {t('newConnection.configureIamAuth')}
                                </button>
                            </div>
                        )}
                    {/* Database (single) — shown unless the connection has opted into
              multi-database selection (flat drivers are always opted in) or
              the plugin hides it through its manifest `connection_fields` */}
                    {!isUriPassthrough &&
                        !isOptedInMultiDb &&
                        !singleDatabase &&
                        !databaseField?.hidden && (
                            <div className="flex flex-col gap-1">
                                <div className="flex items-center justify-between">
                                    <label className="text-[10px] uppercase font-semibold tracking-wider text-muted">
                                        {databaseField?.label ?? t('newConnection.dbName')}
                                    </label>
                                    {!hostField?.hidden && (
                                        <button
                                            type="button"
                                            onClick={() => {
                                                void loadDatabases();
                                            }}
                                            disabled={
                                                loadingDatabases || (needsHost && !formData.host)
                                            }
                                            className="flex items-center gap-1 text-xs text-accent disabled:text-muted disabled:cursor-not-allowed transition-colors"
                                        >
                                            {loadingDatabases ? (
                                                <Loader2 size={11} className="animate-spin" />
                                            ) : (
                                                <Database size={11} />
                                            )}
                                            {loadingDatabases
                                                ? t('newConnection.loadingDatabases')
                                                : t('newConnection.loadDatabases')}
                                        </button>
                                    )}
                                </div>
                                {availableDatabases.length > 0 ? (
                                    <Select
                                        value={
                                            typeof formData.database === 'string'
                                                ? formData.database || null
                                                : null
                                        }
                                        options={availableDatabases}
                                        onChange={(val) => updateField('database', val)}
                                        placeholder={t('newConnection.selectDatabase')}
                                        searchPlaceholder={t('common.search')}
                                        noResultsLabel={t('newConnection.noDatabasesFound')}
                                    />
                                ) : (
                                    <input
                                        type="text"
                                        value={
                                            typeof formData.database === 'string'
                                                ? formData.database
                                                : ''
                                        }
                                        onChange={(e) => updateField('database', e.target.value)}
                                        autoCorrect="off"
                                        autoCapitalize="off"
                                        autoComplete="off"
                                        spellCheck={false}
                                        className="w-full px-3 py-2 bg-base border border-strong rounded-md text-sm text-primary placeholder:text-muted placeholder:italic focus:border-focus focus:outline-none transition-colors"
                                        placeholder={
                                            databaseField?.placeholder ??
                                            t('newConnection.dbNamePlaceholder')
                                        }
                                    />
                                )}
                                {databaseLoadError && (
                                    <div className="flex items-center gap-1 text-xs text-accent-error mt-0.5">
                                        <AlertCircle size={11} /> {databaseLoadError}
                                    </div>
                                )}
                            </div>
                        )}

                    {/* Schema-based multi-database opt-in (PostgreSQL): browse multiple
              databases on one connection. Off by default so new and existing
              single-database connections keep the traditional single Database
              field and no Databases tab. Checking it switches to multi-database
              mode. */}
                    {schemaBasedMultiDbCapable && !isUriPassthrough && (
                        <label className="flex items-center gap-2 cursor-pointer select-none w-fit">
                            <input
                                type="checkbox"
                                checked={optedIntoSchemaMultiDb}
                                onChange={(e) => {
                                    const checked = e.target.checked;
                                    setOptedIntoSchemaMultiDb(checked);
                                    if (checked) {
                                        // Entering multi-database mode: clear the single database
                                        // field so the save path persists the opt-in signal (empty
                                        // string = "all databases"), default to all-databases mode,
                                        // and jump to the Databases tab.
                                        setFormData((prev) => ({...prev, database: ''}));
                                        setSelectedDatabasesState([]);
                                        setLoadAllDatabases(true);
                                        setActiveTab('databases');
                                    } else {
                                        // Leaving multi-database mode: restore a blank single
                                        // database field so the user can type the one database.
                                        setFormData((prev) => ({...prev, database: ''}));
                                        setSelectedDatabasesState([]);
                                    }
                                }}
                                className="accent-accent-primary w-3.5 h-3.5 rounded"
                            />
                            <span className="text-xs text-secondary">
                                {t('newConnection.browseMultipleDatabases')}
                            </span>
                        </label>
                    )}

                    {/* Keychain */}
                    <div className="flex flex-col gap-1">
                        <label className="flex items-center gap-2 cursor-pointer select-none w-fit">
                            <input
                                type="checkbox"
                                checked={!!formData.save_in_keychain}
                                onChange={(e) => {
                                    updateField('save_in_keychain', e.target.checked);
                                }}
                                aria-describedby={
                                    formData.save_in_keychain
                                        ? undefined
                                        : 'connection-secrets-plaintext-warning'
                                }
                                className="accent-accent-primary w-3.5 h-3.5 rounded"
                            />
                            <span className="text-xs text-secondary">
                                {t('newConnection.saveKeychain')}
                            </span>
                        </label>
                        {!formData.save_in_keychain && (
                            <p
                                id="connection-secrets-plaintext-warning"
                                className="text-xs text-accent-warning"
                            >
                                {t('newConnection.secretsStoredInPlainText')}
                            </p>
                        )}
                    </div>
                </>
            )}

            {!isEditing && (
                <SlotAnchor
                    name="connection-modal.actions"
                    context={creationActionContext}
                    pluginId={driver}
                />
            )}

            {/* Detect JSON in text columns (per-connection opt-in) */}
            <label className="grid grid-cols-[auto_1fr] items-start gap-x-2 cursor-pointer select-none w-fit">
                <input
                    type="checkbox"
                    checked={detectJsonInTextColumns}
                    onChange={(e) => setDetectJsonInTextColumns(e.target.checked)}
                    className="accent-accent-primary w-3.5 h-3.5 rounded mt-0.5"
                />
                <span className="text-xs text-secondary leading-snug">
                    {t('settings.detectJsonInTextColumns')}
                </span>
                <span className="col-start-2 text-xs text-muted leading-snug">
                    {t('settings.detectJsonInTextColumnsDesc')}
                </span>
            </label>
        </div>
    );

    // ── rendered Appearance tab content (per-connection icon + accent color) ──
    const appearanceTabContent = (
        <div className="space-y-5">
            <AppearanceSection
                value={appearance}
                onChange={setAppearance}
                connectionId={effectiveConnectionId}
                driverManifest={activeDriver}
                connectionName={
                    name ||
                    t('newConnection.unnamedConnection', {defaultValue: 'Unnamed connection'})
                }
                onImageUploaded={handleImageUploaded}
            />
            <TagSelector selectedIds={tagIds} onChange={setTagIds} />
        </div>
    );

    // ── rendered Privacy tab content (per-connection masking overrides, #485) ──
    // Only meaningful for saved connections: the override lists are keyed by
    // the connection id, which new connections only get on save.
    const privacyTabContent = initialConnection ? (
        <div className="space-y-4">
            <p className="text-sm text-secondary leading-relaxed">
                {t('settings.maskingOverridesDesc')}
            </p>
            <MaskingOverridesEditor
                key={initialConnection.id}
                connectionId={initialConnection.id}
            />
        </div>
    ) : null;

    const isReadOnlyConnection =
        formData.read_only === true || activeDriver?.capabilities.readonly === true;
    const mcpApprovalField = localAdmin && (
        <McpApprovalSelect
            value={formData.mcp_approval_mode}
            globalMode={settings.mcpApprovalMode}
            readOnly={isReadOnlyConnection}
            onChange={(mode) => updateField('mcp_approval_mode', mode)}
        />
    );

    const transactionModeField = (
        <TransactionModeSelect
            value={formData.transaction_mode}
            support={manualCommitSupport(
                effectiveConnectionCapabilities(
                    activeDriver?.capabilities ?? null,
                    formData.read_only,
                ),
            )}
            onChange={(mode) => updateField('transaction_mode', mode)}
        />
    );

    // ── rendered Advanced tab content (driver-specific options + startup SQL) ──
    const advancedTabContent = (
        <div className="space-y-4">
            <div className="space-y-1">
                <label className="flex items-center gap-2.5 text-sm text-secondary">
                    <input
                        type="checkbox"
                        checked={
                            formData.read_only === true ||
                            activeDriver?.capabilities.readonly === true
                        }
                        disabled={
                            activeDriver?.capabilities.readonly === true ||
                            (!formData.read_only &&
                                !supportsReadOnlyQueries(activeDriver?.capabilities))
                        }
                        onChange={(event) => updateField('read_only', event.target.checked)}
                        className="accent-accent-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                    />
                    {t('readOnly.label')}
                </label>
                <p className="text-xs text-muted">
                    {t(
                        supportsReadOnlyQueries(activeDriver?.capabilities)
                            ? 'readOnly.description'
                            : 'readOnly.unsupported',
                    )}
                </p>
            </div>
            {transactionModeField}
            {mcpApprovalField}
            {localAdmin && driver === 'mysql' && (
                <div className="space-y-1">
                    <div className="flex items-center gap-2">
                        <label className="flex items-center gap-2.5 text-sm text-secondary">
                            <input
                                type="checkbox"
                                checked={formData.mcp_skip_read_only_transaction === true}
                                onChange={(event) =>
                                    updateField(
                                        'mcp_skip_read_only_transaction',
                                        event.target.checked,
                                    )
                                }
                                aria-describedby={mcpReadOnlyTransactionWarningId}
                                className="accent-accent-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                            />
                            {t('newConnection.mcpSkipReadOnlyTransaction')}
                        </label>
                        <UpdateTooltip label={t('newConnection.mcpSkipReadOnlyTransactionHelp')}>
                            <button
                                type="button"
                                aria-label={t('newConnection.mcpSkipReadOnlyTransactionHelpLabel')}
                                className="inline-flex rounded text-muted hover:text-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                            >
                                <CircleHelp size={14} aria-hidden="true" />
                            </button>
                        </UpdateTooltip>
                    </div>
                    <p id={mcpReadOnlyTransactionWarningId} className="text-xs text-accent-warning">
                        {t('newConnection.mcpSkipReadOnlyTransactionWarning')}
                    </p>
                </div>
            )}
            {/* MySQL: PIPES_AS_CONCAT compatibility (Vitess/PlanetScale) */}
            {driver === 'mysql' && (
                <div className="flex flex-col gap-1">
                    <label className="flex items-center gap-2.5 cursor-pointer select-none w-fit">
                        <input
                            type="checkbox"
                            id="pipes-as-concat-toggle"
                            checked={formData.pipes_as_concat !== false}
                            onChange={(e) =>
                                updateField('pipes_as_concat', e.target.checked ? undefined : false)
                            }
                            className="accent-accent-primary w-3.5 h-3.5 rounded"
                        />
                        <span className="text-sm font-medium text-secondary">
                            {t('newConnection.pipesAsConcat', {
                                defaultValue: 'Set PIPES_AS_CONCAT sql_mode on connect',
                            })}
                        </span>
                    </label>
                    <p className="text-xs text-muted">
                        {t('newConnection.pipesAsConcatHint', {
                            defaultValue:
                                'Leave enabled — Tabularis automatically skips it on servers that reject it (Vitess/PlanetScale).',
                        })}
                    </p>
                </div>
            )}

            <div className="space-y-2">
                <label className="text-[10px] uppercase font-semibold tracking-wider text-muted block">
                    {t('newConnection.startupScript', {defaultValue: 'Startup Script'})}
                </label>
                <p className="text-xs text-muted leading-snug">
                    {t('newConnection.startupScriptDescription', {
                        defaultValue:
                            'SQL run on every new connection to this data source. Use it for session settings such as SET / set_config (e.g. bypassing RLS). Separate statements with semicolons.',
                    })}
                </p>
                <div className="border border-strong rounded-md overflow-hidden h-48">
                    <SqlEditorWrapper
                        editorKey={`startup-script-${initialConnection?.id ?? 'new'}`}
                        initialValue={formData.startup_script ?? ''}
                        onChange={(value) => updateField('startup_script', value)}
                        onRun={() => {}}
                        height="100%"
                        options={{
                            placeholder: t('newConnection.startupScriptPlaceholder', {
                                defaultValue: "SELECT set_config('app.bypass_rls', 'on', false);",
                            }),
                            minimap: {enabled: false},
                        }}
                    />
                </div>
            </div>

            {(isPostgresDialect || isMysqlDialect) && (
                <div className="flex flex-col gap-1">
                    <FieldInput
                        label={t('newConnection.connectTimeout')}
                        value={formData.connect_timeout_secs}
                        onChange={(v) =>
                            updateField('connect_timeout_secs', parseConnectTimeoutSecs(v))
                        }
                        type="number"
                        placeholder={isMysqlDialect ? '60' : undefined}
                    />
                    <p className="text-xs text-muted leading-snug">
                        {t('newConnection.connectTimeoutHint')}
                    </p>
                </div>
            )}

            {showsQueryTimeout && (
                <div className="flex flex-col gap-1">
                    <FieldInput
                        label={t('newConnection.queryTimeout')}
                        value={formData.query_timeout_secs}
                        onChange={(v) =>
                            updateField('query_timeout_secs', parseQueryTimeoutSecs(v))
                        }
                        type="number"
                    />
                    <p className="text-xs text-muted leading-snug">
                        {t('newConnection.queryTimeoutHint')}
                    </p>
                </div>
            )}

            {/* PostgreSQL: pooler mode (PgBouncer transaction/session) */}
            {isPostgresDialect && (
                <div className="flex flex-col gap-1">
                    <label className="text-[10px] uppercase font-semibold tracking-wider text-muted block">
                        {t('newConnection.poolerMode')}
                    </label>
                    <Select
                        value={formData.pooler_mode ?? 'none'}
                        options={['none', 'transaction', 'session']}
                        labels={{
                            none: t('newConnection.poolerModes.none'),
                            transaction: t('newConnection.poolerModes.transaction'),
                            session: t('newConnection.poolerModes.session'),
                        }}
                        onChange={(v) => updateField('pooler_mode', v === 'none' ? undefined : v)}
                        searchable={false}
                    />
                    {formData.pooler_mode === 'transaction' && (
                        <p className="text-xs text-muted leading-snug">
                            {t('newConnection.poolerModeTransactionHint')}
                        </p>
                    )}
                </div>
            )}

            <div className="space-y-2 border-t border-default pt-4">
                <label className="text-[10px] uppercase font-semibold tracking-wider text-muted block">
                    {t('settings.network.connectionProxy', {
                        defaultValue: 'Proxy',
                    })}
                </label>
                <p className="text-xs text-muted leading-snug">
                    {t('settings.network.connectionProxyDesc', {
                        defaultValue:
                            'Override the global proxy for this connection’s database and SSH traffic. When an SSH tunnel is used, the proxy applies to the bastion hop; the local tunnel leg is not re-proxied.',
                    })}
                </p>
                <ProxyOverrideEditor
                    value={formData.proxy ?? defaultProxyOverride('inherit')}
                    onChange={(proxy) => updateField('proxy', normalizeProxyOverride(proxy))}
                    passwordSlot={
                        initialConnection?.id ? proxyKeychainConnection(initialConnection.id) : null
                    }
                />
                {!initialConnection?.id && formData.proxy?.mode === 'custom' && (
                    <p className="text-xs text-muted">
                        {t('settings.network.passwordAfterSave', {
                            defaultValue:
                                'Save the connection first to store a proxy password in the keychain.',
                        })}
                    </p>
                )}
            </div>
        </div>
    );

    // ── rendered Databases tab content (multi-db selection) ──
    const databasesTabContent = (
        <div className="space-y-3">
            {/* A plugin's own database (manifest `connection_fields.database`),
              above the mode switch because both modes use it */}
            {showsDefaultDatabaseInput && (
                <div className="space-y-1.5">
                    <label
                        htmlFor={defaultDatabaseInputId}
                        className="block text-xs font-medium text-secondary"
                    >
                        {databaseField?.label ?? t('newConnection.dbName')}
                    </label>
                    <input
                        id={defaultDatabaseInputId}
                        type="text"
                        value={typeof formData.database === 'string' ? formData.database : ''}
                        onChange={(e) => updateField('database', e.target.value)}
                        aria-describedby={defaultDatabaseHintId}
                        autoCorrect="off"
                        autoCapitalize="off"
                        autoComplete="off"
                        spellCheck={false}
                        className="w-full px-3 py-2 bg-base border border-strong rounded-md text-sm text-primary placeholder:text-muted placeholder:italic focus:border-focus focus:outline-none transition-colors"
                        placeholder={
                            databaseField?.placeholder ?? t('newConnection.dbNamePlaceholder')
                        }
                    />
                    <p id={defaultDatabaseHintId} className="text-xs text-muted">
                        {t('newConnection.databasesTabDatabaseHint')}
                    </p>
                </div>
            )}

            {/* Mode switch: automatic (all databases) vs explicit selection */}
            <div className="flex rounded-md border border-strong overflow-hidden w-fit">
                {([true, false] as const).map((allMode) => (
                    <button
                        key={String(allMode)}
                        type="button"
                        onClick={() => {
                            setLoadAllDatabases(allMode);
                            if (allMode) setDatabasesTabError(false);
                        }}
                        className={clsx(
                            'px-3 py-1.5 text-xs font-medium transition-colors',
                            loadAllDatabases === allMode
                                ? 'bg-accent-primary text-inverse'
                                : 'bg-elevated text-secondary hover:text-primary',
                        )}
                    >
                        {allMode
                            ? t('newConnection.allDatabases', {
                                  defaultValue: 'All databases',
                              })
                            : t('newConnection.chooseDatabases', {
                                  defaultValue: 'Choose databases',
                              })}
                    </button>
                ))}
            </div>

            {loadAllDatabases ? (
                <div className="flex items-start gap-2.5 p-3 border border-strong rounded-md bg-base">
                    <Database size={14} className="text-accent shrink-0 mt-0.5" />
                    <p className="text-xs text-secondary leading-relaxed">
                        {t('newConnection.allDatabasesHint', {
                            defaultValue:
                                'Every database on the server is loaded automatically when connecting. Databases created or dropped on the server show up on their own — no need to edit this connection.',
                        })}
                    </p>
                </div>
            ) : (
                <>
                    {selectedDatabasesState.length > 0 && (
                        <DefaultDatabaseSelect
                            databases={selectedDatabasesState}
                            onChange={setSelectedDatabasesState}
                        />
                    )}
                    <div className="flex items-center justify-between">
                        <p className="text-xs text-muted">
                            {t('newConnection.selectDatabasesHint', {
                                defaultValue: 'Select the databases to include in this connection.',
                            })}
                        </p>
                        <button
                            type="button"
                            onClick={() => {
                                void loadDatabases();
                            }}
                            disabled={loadingDatabases || (needsHost && !formData.host)}
                            className="flex items-center gap-1 text-xs text-accent disabled:text-muted disabled:cursor-not-allowed transition-colors shrink-0"
                        >
                            {loadingDatabases ? (
                                <Loader2 size={11} className="animate-spin" />
                            ) : (
                                <Database size={11} />
                            )}
                            {loadingDatabases
                                ? t('newConnection.loadingDatabases')
                                : t('newConnection.loadDatabases')}
                        </button>
                    </div>
                    {databaseLoadError && (
                        <div className="flex items-center gap-1 text-xs text-accent-error">
                            <AlertCircle size={11} /> {databaseLoadError}
                        </div>
                    )}
                    {availableDatabases.length > 0 ? (
                        <div className="border border-strong rounded-md overflow-hidden">
                            <div className="flex items-center gap-2 px-2.5 py-1.5 border-b border-default bg-base">
                                <input
                                    type="text"
                                    value={dbSearchQuery}
                                    onChange={(e) => setDbSearchQuery(e.target.value)}
                                    placeholder={t('common.search')}
                                    autoCorrect="off"
                                    autoCapitalize="off"
                                    autoComplete="off"
                                    spellCheck={false}
                                    className="flex-1 bg-transparent text-xs text-primary placeholder:text-muted outline-none"
                                />
                                <button
                                    type="button"
                                    onClick={() => {
                                        const filteredDbs = availableDatabases.filter((db) =>
                                            db.toLowerCase().includes(dbSearchQuery.toLowerCase()),
                                        );
                                        const allSel = filteredDbs.every((db) =>
                                            selectedDatabasesState.includes(db),
                                        );
                                        if (allSel) {
                                            setSelectedDatabasesState((prev) =>
                                                prev.filter((db) => !filteredDbs.includes(db)),
                                            );
                                        } else {
                                            setSelectedDatabasesState((prev) =>
                                                Array.from(new Set([...prev, ...filteredDbs])),
                                            );
                                            if (databasesTabError) setDatabasesTabError(false);
                                        }
                                    }}
                                    className="text-xs text-accent whitespace-nowrap shrink-0"
                                >
                                    {availableDatabases
                                        .filter((db) =>
                                            db.toLowerCase().includes(dbSearchQuery.toLowerCase()),
                                        )
                                        .every((db) => selectedDatabasesState.includes(db))
                                        ? t('sidebar.deselectAll')
                                        : t('sidebar.selectAll')}
                                </button>
                            </div>
                            <div className="max-h-[300px] overflow-y-auto">
                                {availableDatabases
                                    .filter((db) =>
                                        db.toLowerCase().includes(dbSearchQuery.toLowerCase()),
                                    )
                                    .map((db) => {
                                        const sel = selectedDatabasesState.includes(db);
                                        return (
                                            <button
                                                key={db}
                                                type="button"
                                                aria-pressed={sel}
                                                onClick={() => {
                                                    setSelectedDatabasesState((prev) =>
                                                        sel
                                                            ? prev.filter((d) => d !== db)
                                                            : [...prev, db],
                                                    );
                                                    if (databasesTabError && !sel)
                                                        setDatabasesTabError(false);
                                                }}
                                                className={clsx(
                                                    'w-full text-left flex items-center gap-2 px-2.5 py-1.5 cursor-pointer text-sm transition-colors hover:bg-surface-secondary select-none focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus',
                                                    sel ? 'text-primary' : 'text-muted',
                                                )}
                                            >
                                                <span
                                                    className={clsx(
                                                        'shrink-0',
                                                        sel ? 'text-accent' : 'text-muted',
                                                    )}
                                                >
                                                    {sel ? (
                                                        <CheckSquare size={13} />
                                                    ) : (
                                                        <Square size={13} />
                                                    )}
                                                </span>
                                                <span className="truncate">{db}</span>
                                            </button>
                                        );
                                    })}
                            </div>
                            <div className="px-2.5 py-1.5 border-t border-default bg-base text-xs text-muted">
                                {selectedDatabasesState.length > 0
                                    ? t('newConnection.selectedDatabases', {
                                          count: selectedDatabasesState.length,
                                      })
                                    : t('newConnection.noDatabasesSelected')}
                            </div>
                        </div>
                    ) : (
                        <div className="flex flex-col items-center justify-center py-8 gap-2 text-muted border border-dashed border-strong rounded-md">
                            <Database size={20} className="opacity-40" />
                            <p className="text-xs">
                                {t('newConnection.loadDatabasesHint', {
                                    defaultValue:
                                        'Click Load Databases to fetch available databases.',
                                })}
                            </p>
                        </div>
                    )}
                </>
            )}
        </div>
    );

    // ── rendered SSL tab content ──
    const selectedSslMode =
        formData.ssl_mode ||
        (driver === 'clickhouse' ? 'disable' : isPostgresDialect ? 'prefer' : 'required');
    // ClickHouse only offers disable/require, neither of which verifies a certificate.
    const sslModeFamily: SslModeFamily | null =
        driver === 'clickhouse' ? null : isPostgresDialect ? 'postgres' : 'mysql';
    const showUnverifiedSslHint =
        sslModeFamily !== null &&
        shouldShowUnverifiedSslHint(formData.host, selectedSslMode, sslModeFamily);
    const suggestedSslMode =
        sslModeFamily === null ? null : suggestedVerifyingSslMode(sslModeFamily);
    const sslTabContent = (
        <div className="space-y-4">
            <p className="text-xs text-muted">
                {t('newConnection.sslDescription', {
                    defaultValue: 'Configure SSL/TLS for secure database connections (optional).',
                })}
            </p>

            {/* SSL Mode */}
            <div className="flex flex-col gap-1">
                <label
                    htmlFor={sslModeSelectId}
                    className="text-[10px] uppercase font-semibold tracking-wider text-muted"
                >
                    {t('newConnection.sslMode', {defaultValue: 'SSL Mode'})}
                </label>
                <Select
                    id={sslModeSelectId}
                    ariaDescribedBy={showUnverifiedSslHint ? sslModeHintId : undefined}
                    value={selectedSslMode}
                    options={
                        driver === 'clickhouse'
                            ? ['disable', 'require']
                            : isPostgresDialect
                              ? [
                                    'disable',
                                    'allow',
                                    'prefer',
                                    'require',
                                    'verify-ca',
                                    'verify-full',
                                ]
                              : [
                                    'disabled',
                                    'preferred',
                                    'required',
                                    'verify_ca',
                                    'verify_identity',
                                ]
                    }
                    labels={
                        driver === 'clickhouse'
                            ? {
                                  disable: t('newConnection.sslModes.disable', {
                                      defaultValue: 'Disable',
                                  }),
                                  require: t('newConnection.sslModes.require', {
                                      defaultValue: 'Require',
                                  }),
                              }
                            : isPostgresDialect
                              ? {
                                    disable: t('newConnection.sslModes.disable', {
                                        defaultValue: 'Disable',
                                    }),
                                    allow: t('newConnection.sslModes.allow', {
                                        defaultValue: 'Allow',
                                    }),
                                    prefer: t('newConnection.sslModes.prefer', {
                                        defaultValue: 'Prefer',
                                    }),
                                    require: t('newConnection.sslModes.require', {
                                        defaultValue: 'Require',
                                    }),
                                    'verify-ca': t('newConnection.sslModes.verify-ca', {
                                        defaultValue: 'Verify CA',
                                    }),
                                    'verify-full': t('newConnection.sslModes.verify-full', {
                                        defaultValue: 'Verify Full',
                                    }),
                                }
                              : {
                                    disabled: t('newConnection.sslModes.disabled', {
                                        defaultValue: 'Disabled',
                                    }),
                                    preferred: t('newConnection.sslModes.preferred', {
                                        defaultValue: 'Preferred',
                                    }),
                                    required: t('newConnection.sslModes.required', {
                                        defaultValue: 'Required',
                                    }),
                                    verify_ca: t('newConnection.sslModes.verify_ca', {
                                        defaultValue: 'Verify CA',
                                    }),
                                    verify_identity: t('newConnection.sslModes.verify_identity', {
                                        defaultValue: 'Verify Identity',
                                    }),
                                }
                    }
                    onChange={(v) => {
                        updateField('ssl_mode', v);
                        // Cleartext auth and RDS IAM must never go over a TLS-off
                        // connection. `Preferred` is also TLS-off for our purposes
                        // (opportunistic — the backend force-upgrades it to Required
                        // for IAM, but the UI must reflect what the user picked so
                        // the persisted value matches the visible checkbox).
                        if (driver === 'mysql') {
                            const effectiveSslMode = v || 'required';
                            const tlsOff = !['required', 'verify_ca', 'verify_identity'].includes(
                                effectiveSslMode,
                            );
                            if (tlsOff) {
                                updateField('enable_cleartext_plugin', false);
                                updateField('use_iam_auth', false);
                                updateField('iam_auto_generate_token', false);
                                updateField('iam_prompt_mfa', false);
                            }
                        }
                    }}
                    searchable={false}
                />
                {showUnverifiedSslHint && suggestedSslMode && (
                    <p id={sslModeHintId} className="text-xs text-muted leading-snug">
                        {t('newConnection.sslUnverifiedRemoteHint', {
                            mode: suggestedSslMode,
                            defaultValue:
                                'This mode does not verify the server certificate. For a remote host, use {{mode}}.',
                        })}
                    </p>
                )}
            </div>

            {/* SSL Certificate Files */}
            {formData.ssl_mode &&
                formData.ssl_mode !== 'disable' &&
                formData.ssl_mode !== 'disabled' && (
                    <div className="space-y-3 pt-2">
                        <p className="text-xs text-muted">
                            {t('newConnection.sslCertificatesOptional', {
                                defaultValue:
                                    'Certificate paths are optional. Leave empty to use system defaults.',
                            })}
                        </p>

                        {/* CA Certificate */}
                        <div className="flex flex-col gap-1">
                            <label className="text-[10px] uppercase font-semibold tracking-wider text-muted">
                                {t('newConnection.sslCa', {defaultValue: 'CA Certificate'})}
                            </label>
                            <div className="flex gap-2">
                                <input
                                    type="text"
                                    value={formData.ssl_ca || ''}
                                    onChange={(e) => updateField('ssl_ca', e.target.value)}
                                    placeholder="/path/to/ca-cert.pem"
                                    autoCorrect="off"
                                    autoCapitalize="off"
                                    autoComplete="off"
                                    spellCheck={false}
                                    className="flex-1 px-3 py-2 bg-base border border-strong rounded-md text-sm text-primary placeholder:text-muted placeholder:italic focus:border-focus focus:outline-none transition-colors"
                                />
                                <button
                                    type="button"
                                    onClick={async () => {
                                        const selected = await open({
                                            multiple: false,
                                            directory: false,
                                            filters: [
                                                {
                                                    name: 'Certificate Files',
                                                    extensions: ['pem', 'crt', 'cer', 'der'],
                                                },
                                                {name: 'All Files', extensions: ['*']},
                                            ],
                                        });
                                        if (selected) updateField('ssl_ca', selected);
                                    }}
                                    className="px-3 py-2 bg-base hover:bg-surface-secondary border border-strong rounded-md text-muted hover:text-primary transition-colors"
                                    title={t('newConnection.browseFile', {defaultValue: 'Browse'})}
                                >
                                    <FolderOpen size={15} />
                                </button>
                            </div>
                        </div>

                        {/* Client Certificate */}
                        <div className="flex flex-col gap-1">
                            <label className="text-[10px] uppercase font-semibold tracking-wider text-muted">
                                {t('newConnection.sslCert', {defaultValue: 'Client Certificate'})}
                            </label>
                            <div className="flex gap-2">
                                <input
                                    type="text"
                                    value={formData.ssl_cert || ''}
                                    onChange={(e) => updateField('ssl_cert', e.target.value)}
                                    placeholder="/path/to/client-cert.pem"
                                    autoCorrect="off"
                                    autoCapitalize="off"
                                    autoComplete="off"
                                    spellCheck={false}
                                    className="flex-1 px-3 py-2 bg-base border border-strong rounded-md text-sm text-primary placeholder:text-muted placeholder:italic focus:border-focus focus:outline-none transition-colors"
                                />
                                <button
                                    type="button"
                                    onClick={async () => {
                                        const selected = await open({
                                            multiple: false,
                                            directory: false,
                                            filters: [
                                                {
                                                    name: 'Certificate Files',
                                                    extensions: ['pem', 'crt', 'cer', 'der'],
                                                },
                                                {name: 'All Files', extensions: ['*']},
                                            ],
                                        });
                                        if (selected) updateField('ssl_cert', selected);
                                    }}
                                    className="px-3 py-2 bg-base hover:bg-surface-secondary border border-strong rounded-md text-muted hover:text-primary transition-colors"
                                    title={t('newConnection.browseFile', {defaultValue: 'Browse'})}
                                >
                                    <FolderOpen size={15} />
                                </button>
                            </div>
                        </div>

                        {/* Client Key */}
                        <div className="flex flex-col gap-1">
                            <label className="text-[10px] uppercase font-semibold tracking-wider text-muted">
                                {t('newConnection.sslKey', {defaultValue: 'Client Key'})}
                            </label>
                            <div className="flex gap-2">
                                <input
                                    type="text"
                                    value={formData.ssl_key || ''}
                                    onChange={(e) => updateField('ssl_key', e.target.value)}
                                    placeholder="/path/to/client-key.pem"
                                    autoCorrect="off"
                                    autoCapitalize="off"
                                    autoComplete="off"
                                    spellCheck={false}
                                    className="flex-1 px-3 py-2 bg-base border border-strong rounded-md text-sm text-primary placeholder:text-muted placeholder:italic focus:border-focus focus:outline-none transition-colors"
                                />
                                <button
                                    type="button"
                                    onClick={async () => {
                                        const selected = await open({
                                            multiple: false,
                                            directory: false,
                                            filters: [
                                                {name: 'Key Files', extensions: ['pem', 'key']},
                                                {name: 'All Files', extensions: ['*']},
                                            ],
                                        });
                                        if (selected) updateField('ssl_key', selected);
                                    }}
                                    className="px-3 py-2 bg-base hover:bg-surface-secondary border border-strong rounded-md text-muted hover:text-primary transition-colors"
                                    title={t('newConnection.browseFile', {defaultValue: 'Browse'})}
                                >
                                    <FolderOpen size={15} />
                                </button>
                            </div>
                        </div>
                    </div>
                )}

            {/* AWS RDS IAM authentication (MySQL only).
          Rendered outside the SSL Certificate Files block so it stays
          reachable for new connections (where formData.ssl_mode is "" and
          the cert block is hidden), and so that switching SSL to Disabled
          doesn't unmount it while the underlying flag is still true. */}
            {driver === 'mysql' &&
                (() => {
                    const effectiveSslMode = formData.ssl_mode || 'required';
                    // Force-upgrade mirrors the backend: Preferred is opportunistic TLS
                    // and would let the pre-signed token travel in cleartext under the
                    // mysql_clear_password plugin.
                    const tlsOff = !['required', 'verify_ca', 'verify_identity'].includes(
                        effectiveSslMode,
                    );
                    return (
                        <div className="space-y-1.5 pt-2 border-t border-strong">
                            <label
                                className={clsx(
                                    'flex items-center gap-2.5 select-none w-fit',
                                    tlsOff ? 'cursor-not-allowed opacity-50' : 'cursor-pointer',
                                )}
                            >
                                <input
                                    type="checkbox"
                                    id="iam-auth-toggle"
                                    checked={!tlsOff && !!formData.use_iam_auth}
                                    disabled={tlsOff}
                                    onChange={(e) => {
                                        const enabled = e.target.checked;
                                        updateField('use_iam_auth', enabled);
                                        if (!enabled) {
                                            updateField('iam_auto_generate_token', false);
                                            updateField('iam_prompt_mfa', false);
                                        }
                                    }}
                                    className="accent-accent-primary w-3.5 h-3.5 rounded"
                                />
                                <span className="text-sm font-medium text-secondary">
                                    {t('newConnection.useIamAuth', {
                                        defaultValue: 'Use AWS IAM Authentication (RDS)',
                                    })}
                                </span>
                            </label>
                            <p className="text-xs text-muted">
                                {t('newConnection.useIamAuthHint', {
                                    defaultValue:
                                        'The password field is treated as an RDS auth token (from `aws rds generate-db-auth-token`). Requires TLS. Tokens expire every 15 minutes.',
                                })}
                            </p>
                            {formData.use_iam_auth && !tlsOff && localAdmin && (
                                <div className="mt-3 ml-1 pl-3 border-l-2 border-default space-y-3">
                                    <label className="flex items-center gap-2.5 cursor-pointer select-none w-fit">
                                        <input
                                            type="checkbox"
                                            id="iam-auto-generate-toggle"
                                            checked={!!formData.iam_auto_generate_token}
                                            onChange={(e) => {
                                                const checked = e.target.checked;
                                                updateField('iam_auto_generate_token', checked);
                                                if (!checked) {
                                                    updateField('iam_prompt_mfa', false);
                                                }
                                            }}
                                            className="accent-accent-primary w-3.5 h-3.5 rounded"
                                        />
                                        <span className="text-xs font-medium text-secondary">
                                            {t('newConnection.iamAutoGenerateToken')}
                                        </span>
                                    </label>
                                    <p className="text-xs text-muted">
                                        {t('newConnection.iamAutoGenerateTokenHint')}
                                    </p>

                                    {formData.iam_auto_generate_token && (
                                        <div className="space-y-3">
                                            <div className="grid grid-cols-2 gap-3">
                                                <FieldInput
                                                    label={t('newConnection.ssmProfile')}
                                                    value={formData.iam_aws_profile}
                                                    onChange={(v) =>
                                                        updateField('iam_aws_profile', v)
                                                    }
                                                    placeholder="rds"
                                                />
                                                <FieldInput
                                                    label={t('newConnection.ssmRegion')}
                                                    value={formData.iam_aws_region}
                                                    onChange={(v) =>
                                                        updateField('iam_aws_region', v)
                                                    }
                                                    placeholder="eu-central-1"
                                                />
                                            </div>
                                            <div className="space-y-1">
                                                <label className="flex items-center gap-2.5 cursor-pointer select-none w-fit">
                                                    <input
                                                        type="checkbox"
                                                        id="iam-prompt-mfa-toggle"
                                                        checked={!!formData.iam_prompt_mfa}
                                                        onChange={(e) =>
                                                            updateField(
                                                                'iam_prompt_mfa',
                                                                e.target.checked,
                                                            )
                                                        }
                                                        className="accent-accent-primary w-3.5 h-3.5 rounded"
                                                    />
                                                    <span className="text-xs font-medium text-secondary">
                                                        {t('newConnection.iamPromptMfa')}
                                                    </span>
                                                </label>
                                                <p className="text-xs text-muted">
                                                    {t('newConnection.iamPromptMfaHint')}
                                                </p>
                                            </div>
                                        </div>
                                    )}
                                </div>
                            )}
                            {formData.use_iam_auth && tlsOff && (
                                <p className="text-xs text-accent-warning">
                                    {t('newConnection.useIamAuthTlsRequired', {
                                        defaultValue:
                                            'Select an enforced TLS mode above (Required, Verify CA, or Verify Identity) to use AWS IAM authentication.',
                                    })}
                                </p>
                            )}
                        </div>
                    );
                })()}

            {/* Cleartext password plugin (MySQL/MariaDB only) */}
            {driver === 'mysql' &&
                (() => {
                    const effectiveSslMode = formData.ssl_mode || 'required';
                    // Cleartext credentials must travel over enforced TLS. `preferred`
                    // only attempts TLS and can silently fall back to plaintext, so it is
                    // gated off here to match the backend (build_mysql_options).
                    const tlsOff = !['required', 'verify_ca', 'verify_identity'].includes(
                        effectiveSslMode,
                    );
                    return (
                        <div className="space-y-1.5 pt-2 border-t border-strong">
                            <label
                                className={clsx(
                                    'flex items-center gap-2.5 select-none w-fit',
                                    tlsOff ? 'cursor-not-allowed opacity-50' : 'cursor-pointer',
                                )}
                            >
                                <input
                                    type="checkbox"
                                    id="cleartext-plugin-toggle"
                                    checked={!tlsOff && !!formData.enable_cleartext_plugin}
                                    disabled={tlsOff}
                                    onChange={(e) =>
                                        updateField('enable_cleartext_plugin', e.target.checked)
                                    }
                                    className="accent-accent-primary w-3.5 h-3.5 rounded"
                                />
                                <span className="text-sm font-medium text-secondary">
                                    {t('newConnection.enableCleartextPlugin', {
                                        defaultValue: 'Enable cleartext password plugin',
                                    })}
                                </span>
                            </label>
                            <p className="text-xs text-muted">
                                {tlsOff
                                    ? t('newConnection.enableCleartextPluginTlsRequired', {
                                          defaultValue:
                                              'Select an enforced TLS mode above (Required, Verify CA, or Verify Identity) to use the cleartext password plugin.',
                                      })
                                    : t('newConnection.enableCleartextPluginHint', {
                                          defaultValue:
                                              'Sends the password using mysql_clear_password. Required for bastions like Warpgate. Only used over a TLS connection.',
                                      })}
                            </p>
                        </div>
                    );
                })()}
        </div>
    );

    // ── rendered SSH tab content ──
    const handleSshEnabledChange = (enabled: boolean) => {
        invalidateSshTest();
        setFormData((previous) => ({
            ...previous,
            ssh_enabled: enabled,
            ssh_port: enabled && !previous.ssh_port ? 22 : previous.ssh_port,
            k8s_enabled: enabled && previous.k8s_enabled ? false : previous.k8s_enabled,
            ssm_enabled: enabled && previous.ssm_enabled ? false : previous.ssm_enabled,
        }));
        if (enabled && formData.k8s_enabled) {
            invalidateK8sDiscovery();
            invalidateInlineK8sTest();
        }
    };

    // Opens by itself for a saved target until the user toggles it.
    const dockerSectionExpanded = isDockerSectionOpen ?? dockerTargetSet;
    const dockerTargetSummary = formData.docker_compose_service?.trim()
        ? [formData.docker_compose_project?.trim(), formData.docker_compose_service.trim()]
              .filter(Boolean)
              .join('/')
        : (formData.docker_container?.trim() ?? '');
    const isSelectedDockerContainer = (container: DockerContainerInfo) =>
        container.compose_service
            ? container.compose_service === formData.docker_compose_service &&
              (container.compose_project ?? undefined) === formData.docker_compose_project
            : container.name === formData.docker_container;
    // Containers exposing the database port first: likely what is wanted.
    const dockerFilterTerm = dockerFilter.trim().toLowerCase();
    const sortedDockerContainers =
        dockerDetect.status === 'done'
            ? dockerDetect.containers
                  .filter(
                      (container) =>
                          !dockerFilterTerm ||
                          [
                              container.name,
                              container.image,
                              container.compose_project,
                              container.compose_service,
                              ...container.networks,
                          ].some((value) => value?.toLowerCase().includes(dockerFilterTerm)),
                  )
                  .sort(
                      (a, b) =>
                          Number(b.ports.includes(Number(formData.port))) -
                          Number(a.ports.includes(Number(formData.port))),
                  )
            : [];

    const sshTabContent = !isNetworkDriver ? (
        <p className="text-xs text-muted italic">
            {t('newConnection.sshNotAvailable', {
                defaultValue: 'SSH is not available for this driver.',
            })}
        </p>
    ) : (
        <div className="space-y-4">
            {formData.ssh_enabled && (
                <div className="space-y-4">
                    {/* Mode tabs */}
                    <div className="flex rounded-md border border-strong overflow-hidden w-fit">
                        {(['existing', 'inline'] as const).map((mode) => (
                            <button
                                key={mode}
                                type="button"
                                onClick={() => {
                                    invalidateSshTest();
                                    setSshMode(mode);
                                    if (mode === 'existing') {
                                        updateField('ssh_host', undefined);
                                        updateField('ssh_user', undefined);
                                        updateField('ssh_password', undefined);
                                        updateField('ssh_key_file', undefined);
                                        updateField('ssh_key_passphrase', undefined);
                                        setSshPasswordDirty(false);
                                    } else {
                                        updateField('ssh_connection_id', undefined);
                                    }
                                }}
                                className={clsx(
                                    'px-3 py-1.5 text-xs font-medium transition-colors',
                                    sshMode === mode
                                        ? 'bg-accent-primary text-inverse'
                                        : 'bg-elevated text-secondary hover:text-primary',
                                )}
                            >
                                {mode === 'existing'
                                    ? t('newConnection.useSshConnection')
                                    : t('newConnection.createInlineSsh')}
                            </button>
                        ))}
                    </div>

                    {/* Existing SSH connection */}
                    {sshMode === 'existing' && (
                        <div className="space-y-3">
                            <div className="flex flex-col gap-1">
                                <label className="text-[10px] uppercase font-semibold tracking-wider text-muted">
                                    {t('newConnection.selectSshConnection')}
                                </label>
                                <Select
                                    value={formData.ssh_connection_id || null}
                                    options={sshConnections.map((conn) => conn.id)}
                                    labels={Object.fromEntries(
                                        sshConnections.map((conn) => [
                                            conn.id,
                                            `${conn.name} (${conn.user}@${conn.host}:${conn.port})`,
                                        ]),
                                    )}
                                    onChange={(val) => updateSshField('ssh_connection_id', val)}
                                    placeholder={
                                        sshConnections.length === 0
                                            ? t('newConnection.noSshConnections')
                                            : '-- ' + t('newConnection.selectSshConnection') + ' --'
                                    }
                                    searchable={false}
                                />
                            </div>
                            {formData.ssh_connection_id &&
                                (() => {
                                    const selectedSsh = sshConnections.find(
                                        (conn) => conn.id === formData.ssh_connection_id,
                                    );
                                    const jumpChain = selectedSsh
                                        ? formatJumpChainLabel(selectedSsh, sshConnections)
                                        : null;
                                    return (
                                        <div className="space-y-1">
                                            {jumpChain && (
                                                <p className="text-[11px] text-accent">
                                                    {t('sshConnections.viaJumpHost', {
                                                        chain: jumpChain,
                                                    })}
                                                </p>
                                            )}
                                            <FieldInput
                                                label={t('newConnection.sshUserOverride')}
                                                value={formData.ssh_user}
                                                onChange={(v) =>
                                                    updateSshField('ssh_user', v || undefined)
                                                }
                                                placeholder={selectedSsh?.user || 'user'}
                                            />
                                            <p className="text-[11px] text-muted">
                                                {t('newConnection.sshUserOverrideHint')}
                                            </p>
                                        </div>
                                    );
                                })()}
                            <button
                                type="button"
                                onClick={() => setIsSshModalOpen(true)}
                                className="flex items-center gap-1.5 text-xs text-accent font-medium transition-colors"
                            >
                                <Settings size={12} />
                                {t('newConnection.manageSshConnections')}
                            </button>
                        </div>
                    )}

                    {/* Inline SSH config */}
                    {sshMode === 'inline' && (
                        <div className="space-y-4">
                            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                                <FieldInput
                                    className="col-span-2"
                                    label={t('newConnection.sshHost')}
                                    value={formData.ssh_host}
                                    onChange={(v) => updateSshField('ssh_host', v)}
                                    placeholder="ssh.example.com"
                                />
                                <FieldInput
                                    label={t('newConnection.sshPort')}
                                    value={formData.ssh_port}
                                    onChange={(v) => updateSshField('ssh_port', Number(v))}
                                    type="number"
                                    placeholder="22"
                                />
                            </div>
                            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                                <FieldInput
                                    label={t('newConnection.sshUser')}
                                    value={formData.ssh_user}
                                    onChange={(v) => updateSshField('ssh_user', v)}
                                    placeholder="user"
                                />
                                <div className="flex flex-col gap-1">
                                    <label className="text-[10px] uppercase font-semibold tracking-wider text-muted">
                                        {t('newConnection.sshPassword')}
                                    </label>
                                    <input
                                        type="password"
                                        value={formData.ssh_password ?? ''}
                                        onChange={(e) => {
                                            setSshPasswordDirty(true);
                                            updateSshField('ssh_password', e.target.value);
                                        }}
                                        placeholder={
                                            initialConnection &&
                                            !sshPasswordDirty &&
                                            !formData.ssh_password
                                                ? '••••••••'
                                                : t('newConnection.sshPasswordPlaceholder')
                                        }
                                        autoCorrect="off"
                                        autoCapitalize="off"
                                        autoComplete="off"
                                        spellCheck={false}
                                        className="w-full px-3 py-2 bg-base border border-strong rounded-md text-sm text-primary placeholder:text-muted placeholder:italic focus:border-focus focus:outline-none transition-colors"
                                    />
                                    {formData.save_in_keychain &&
                                        sshPasswordDirty &&
                                        !formData.ssh_password && (
                                            <p className="text-[10px] text-accent-warning flex items-center gap-1 mt-0.5">
                                                <AlertCircle size={10} />{' '}
                                                {t('newConnection.sshPasswordMissing')}
                                            </p>
                                        )}
                                </div>
                            </div>
                            <div className="flex flex-col">
                                <FieldInput
                                    label={t('newConnection.sshKeyFile')}
                                    value={formData.ssh_key_file}
                                    onChange={(v) => updateSshField('ssh_key_file', v)}
                                    placeholder={t('newConnection.sshKeyFilePlaceholder')}
                                />
                                <span className="text-xs text-muted mt-1">
                                    {t('newConnection.sshKeyFileVarsHint')}
                                </span>
                            </div>
                            <FieldInput
                                label={t('newConnection.sshKeyPassphrase')}
                                value={formData.ssh_key_passphrase}
                                onChange={(v) => updateSshField('ssh_key_passphrase', v)}
                                type="password"
                                placeholder={t('newConnection.sshKeyPassphrasePlaceholder')}
                            />
                            <div className="flex items-center gap-2 mt-1">
                                <input
                                    type="checkbox"
                                    id="ssh-prompt-toggle"
                                    checked={!!formData.ssh_allow_passphrase_prompt}
                                    onChange={(e) =>
                                        updateSshField(
                                            'ssh_allow_passphrase_prompt',
                                            e.target.checked,
                                        )
                                    }
                                    className="accent-accent-primary w-3.5 h-3.5 rounded cursor-pointer"
                                />
                                <label
                                    htmlFor="ssh-prompt-toggle"
                                    className="text-xs font-medium text-secondary cursor-pointer select-none"
                                >
                                    {t('newConnection.allowSshPrompt')}
                                </label>
                            </div>
                        </div>
                    )}

                    {/* SSH-only test: verifies the tunnel without touching the database */}
                    <div className="pt-3 border-t border-default space-y-2">
                        {sshSelectionError && (
                            <p
                                role="alert"
                                className="text-xs text-accent-error flex items-center gap-1.5"
                            >
                                <AlertCircle size={12} /> {sshSelectionError}
                            </p>
                        )}
                        <div className="flex items-center gap-3">
                            <button
                                type="button"
                                onClick={testSshTunnel}
                                disabled={sshTestStatus === 'testing' || isActionPending}
                                className={clsx(
                                    'flex items-center gap-2 px-3 py-1.5 rounded-md border text-xs font-medium transition-colors disabled:opacity-50',
                                    sshTestStatus === 'success'
                                        ? 'border-accent-success/50 bg-accent-success/10 text-accent-success'
                                        : sshTestStatus === 'error'
                                          ? 'border-accent-error/50 bg-accent-error/10 text-accent-error'
                                          : 'border-strong bg-elevated text-secondary hover:text-primary hover:bg-surface-secondary',
                                )}
                            >
                                {sshTestStatus === 'testing' ? (
                                    <Loader2 size={13} className="animate-spin" />
                                ) : sshTestStatus === 'success' ? (
                                    <Check size={13} />
                                ) : sshTestStatus === 'error' ? (
                                    <XCircle size={13} />
                                ) : (
                                    <Plug size={13} />
                                )}
                                {t('newConnection.testSsh')}
                            </button>
                            {sshTestStatus === 'testing' && (
                                <button
                                    type="button"
                                    onClick={cancelSshTest}
                                    className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-strong bg-elevated text-xs font-medium text-secondary hover:text-accent-error hover:border-accent-error/50 transition-colors"
                                >
                                    <Square size={11} />
                                    {t('newConnection.stopTest')}
                                </button>
                            )}
                            {sshTestStatus === 'success' && sshTestMessage && (
                                <p
                                    aria-live="polite"
                                    className="text-xs text-accent-success truncate"
                                >
                                    {sshTestMessage}
                                </p>
                            )}
                        </div>
                        <p className="text-[11px] text-muted">{t('newConnection.testSshHint')}</p>
                        {sshTestStatus === 'error' && sshTestError && (
                            <div
                                role="alert"
                                className="flex items-center gap-2 text-xs text-accent-error"
                            >
                                <AlertCircle size={13} className="shrink-0" />
                                <span className="truncate">{t(sshTestError.summaryKey)}</span>
                                <button
                                    type="button"
                                    onClick={() => setIsSshDiagnosticsOpen(true)}
                                    className="shrink-0 underline underline-offset-2 hover:text-accent-error transition-colors"
                                >
                                    {t('common.showDetails')}
                                </button>
                            </div>
                        )}
                    </div>
                </div>
            )}
        </div>
    );

    // ── rendered AWS SSM tab content ──
    const ssmTabContent = !isNetworkDriver ? (
        <p className="text-xs text-muted italic">{t('newConnection.ssmNotAvailable')}</p>
    ) : (
        <div className="space-y-4">
            {formData.ssm_enabled && (
                <div className="space-y-4">
                    {ssmSelectionError && (
                        <p role="alert" className="text-xs text-accent-error">
                            {ssmSelectionError}
                        </p>
                    )}
                    <FieldInput
                        label={t('newConnection.ssmTarget')}
                        value={formData.ssm_target}
                        onChange={(v) => updateSsmField('ssm_target', v)}
                        placeholder="i-0123456789abcdef0"
                    />
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                        <FieldInput
                            label={t('newConnection.ssmProfile')}
                            value={formData.ssm_profile}
                            onChange={(v) => updateSsmField('ssm_profile', v)}
                            placeholder="default"
                        />
                        <FieldInput
                            label={t('newConnection.ssmRegion')}
                            value={formData.ssm_region}
                            onChange={(v) => updateSsmField('ssm_region', v)}
                            placeholder="eu-west-1"
                        />
                    </div>
                    <p className="text-[11px] text-muted">
                        {t('newConnection.ssmForwardHint', {
                            document: resolveSsmDocument(formData.host),
                            host: formData.host?.trim() || 'localhost',
                            port: formData.port ?? '',
                        })}
                    </p>
                    <p className="text-[11px] text-muted">{t('newConnection.ssmIamHint')}</p>

                    <div className="pt-3 border-t border-default space-y-2">
                        <div className="flex items-center gap-3">
                            <button
                                type="button"
                                onClick={testSsmTunnel}
                                disabled={ssmTestStatus === 'testing' || isActionPending}
                                className={clsx(
                                    'flex items-center gap-2 px-3 py-1.5 rounded-md border text-xs font-medium transition-colors disabled:opacity-50',
                                    ssmTestStatus === 'success'
                                        ? 'border-accent-success/50 bg-accent-success/10 text-accent-success'
                                        : ssmTestStatus === 'error'
                                          ? 'border-accent-error/50 bg-accent-error/10 text-accent-error'
                                          : 'border-strong bg-elevated text-secondary hover:text-primary hover:bg-surface-secondary',
                                )}
                            >
                                {ssmTestStatus === 'testing' ? (
                                    <Loader2 size={13} className="animate-spin" />
                                ) : ssmTestStatus === 'success' ? (
                                    <Check size={13} />
                                ) : ssmTestStatus === 'error' ? (
                                    <XCircle size={13} />
                                ) : (
                                    <Plug size={13} />
                                )}
                                {t('newConnection.testSsm')}
                            </button>
                            {ssmTestStatus === 'success' && ssmTestMessage && (
                                <p
                                    aria-live="polite"
                                    className="text-xs text-accent-success truncate"
                                >
                                    {ssmTestMessage}
                                </p>
                            )}
                        </div>
                        <p className="text-[11px] text-muted">{t('newConnection.testSsmHint')}</p>
                        {ssmTestStatus === 'error' && ssmTestMessage && (
                            <p
                                role="alert"
                                className="text-xs text-accent-error flex items-start gap-1.5"
                            >
                                <AlertCircle size={13} className="shrink-0 mt-px" />
                                <span>{ssmTestMessage}</span>
                            </p>
                        )}
                    </div>
                </div>
            )}
        </div>
    );

    // ── rendered K8s tab content ──
    const k8sTabContent = !isNetworkDriver ? (
        <p className="text-xs text-muted italic">
            {t('newConnection.k8sNotAvailable', {
                defaultValue: 'Kubernetes is not available for this driver.',
            })}
        </p>
    ) : (
        <div className="space-y-4">
            {formData.k8s_enabled && (
                <div className="space-y-4">
                    {/* Running kubectl over SSH needs local administrator access in the web UI. */}
                    {localAdmin && (
                        <fieldset className="space-y-1.5">
                            <legend className="text-[10px] uppercase font-semibold tracking-wider text-muted mb-1">
                                {t('newConnection.k8sKubectlOn')}
                            </legend>
                            {(['local', 'remote', 'proxy'] as const).map((place) => (
                                <label
                                    key={place}
                                    className="flex items-start gap-2 cursor-pointer select-none text-xs text-secondary"
                                >
                                    <input
                                        type="radio"
                                        name="k8s-ssh-mode"
                                        value={place}
                                        checked={(formData.k8s_ssh_mode ?? 'local') === place}
                                        onChange={() =>
                                            changeK8sSshRoute({
                                                k8s_ssh_mode: place === 'local' ? undefined : place,
                                            })
                                        }
                                        className="accent-accent-primary w-3.5 h-3.5 mt-0.5 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                                    />
                                    {place === 'local'
                                        ? t('newConnection.k8sKubectlLocal')
                                        : place === 'remote'
                                          ? t('newConnection.k8sKubectlRemote')
                                          : t('newConnection.k8sKubectlProxy')}
                                </label>
                            ))}
                        </fieldset>
                    )}
                    {localAdmin && formData.k8s_ssh_mode && (
                        <div className="flex flex-col gap-1">
                            <label className="text-[10px] uppercase font-semibold tracking-wider text-muted">
                                {t('newConnection.selectSshConnection')}
                            </label>
                            <Select
                                value={formData.ssh_connection_id || null}
                                options={sshConnections.map((conn) => conn.id)}
                                labels={Object.fromEntries(
                                    sshConnections.map((conn) => [
                                        conn.id,
                                        `${conn.name} (${conn.user}@${conn.host}:${conn.port})`,
                                    ]),
                                )}
                                onChange={(val) => changeK8sSshRoute({ssh_connection_id: val})}
                                placeholder={
                                    sshConnections.length === 0
                                        ? t('newConnection.noSshConnections')
                                        : '-- ' + t('newConnection.selectSshConnection') + ' --'
                                }
                                searchable={false}
                            />
                            <p className="text-xs text-muted">
                                {formData.k8s_ssh_mode === 'remote'
                                    ? t('newConnection.k8sKubectlRemoteHint')
                                    : t('newConnection.k8sKubectlProxyHint')}
                            </p>
                        </div>
                    )}
                    {/* Mode tabs */}
                    <div className="flex rounded-md border border-strong overflow-hidden w-fit">
                        {(['existing', 'inline'] as const).map((mode) => (
                            <button
                                key={mode}
                                type="button"
                                onClick={() => handleK8sModeChange(mode)}
                                className={clsx(
                                    'px-3 py-1.5 text-xs font-medium transition-colors',
                                    k8sMode === mode
                                        ? 'bg-accent-primary text-inverse'
                                        : 'bg-elevated text-secondary hover:text-primary',
                                )}
                            >
                                {mode === 'existing'
                                    ? t('newConnection.useK8sConnection', {
                                          defaultValue: 'Saved Connection',
                                      })
                                    : t('newConnection.createInlineK8s', {
                                          defaultValue: 'Inline',
                                      })}
                            </button>
                        ))}
                    </div>

                    {/* Existing K8s connection */}
                    {k8sMode === 'existing' && (
                        <div className="space-y-3">
                            <div className="flex flex-col gap-1">
                                <label className="text-[10px] uppercase font-semibold tracking-wider text-muted">
                                    {t('newConnection.selectK8sConnection', {
                                        defaultValue: 'Select K8s Connection',
                                    })}
                                </label>
                                <div className="flex items-center gap-2">
                                    <Select
                                        className="flex-1"
                                        value={formData.k8s_connection_id || null}
                                        options={k8sConnections.map((conn) => conn.id)}
                                        labels={Object.fromEntries(
                                            k8sConnections.map((conn) => [
                                                conn.id,
                                                `${conn.name} (${conn.context}/${conn.namespace}/${conn.resource_name}:${conn.port})`,
                                            ]),
                                        )}
                                        onChange={handleSavedK8sConnectionChange}
                                        searchPlaceholder={t('common.search')}
                                        noResultsLabel={t('common.noResults')}
                                        placeholder={
                                            k8sConnections.length === 0
                                                ? t('newConnection.noK8sConnections', {
                                                      defaultValue:
                                                          'No saved connections — create one below',
                                                  })
                                                : t('newConnection.chooseK8s', {
                                                      defaultValue: 'Choose a connection...',
                                                  })
                                        }
                                    />
                                    <button
                                        type="button"
                                        onClick={() => setIsK8sModalOpen(true)}
                                        className="px-2.5 py-1.5 text-xs bg-surface-secondary hover:bg-surface-tertiary rounded-md text-secondary transition-colors"
                                    >
                                        {t('newConnection.manageK8s', {
                                            defaultValue: 'Manage',
                                        })}
                                    </button>
                                </div>
                            </div>
                        </div>
                    )}

                    {/* Inline K8s fields */}
                    {k8sMode === 'inline' && (
                        <div className="space-y-3">
                            {formData.k8s_ssh_mode !== 'remote' && (
                                <K8sAdvancedSettings pathOverrides={pathOverrides} />
                            )}
                            {k8sPathActionError && (
                                <p role="alert" className="text-xs text-accent-error">
                                    {k8sPathActionError}
                                </p>
                            )}
                            {k8sSelectionError && (
                                <p role="alert" className="text-xs text-accent-error">
                                    {k8sSelectionError}
                                </p>
                            )}

                            <div className="flex flex-col gap-1">
                                <label className="text-[10px] uppercase font-semibold tracking-wider text-muted">
                                    {t('newConnection.k8sContext', {
                                        defaultValue: 'Context',
                                    })}
                                </label>
                                <Select
                                    value={formData.k8s_context || null}
                                    options={k8sContexts}
                                    onChange={handleInlineContextChange}
                                    searchPlaceholder={t('common.search')}
                                    noResultsLabel={t('common.noResults')}
                                    placeholder={
                                        k8sContexts.length === 0
                                            ? t('k8sConnections.noContexts')
                                            : t('newConnection.chooseContext', {
                                                  defaultValue: 'Choose a context...',
                                              })
                                    }
                                />
                                {k8sDiscoveryErrors.contexts && (
                                    <p role="alert" className="text-xs text-accent-error">
                                        {k8sDiscoveryErrors.contexts}
                                    </p>
                                )}
                            </div>

                            <div className="flex flex-col gap-1">
                                <label className="text-[10px] uppercase font-semibold tracking-wider text-muted">
                                    {t('newConnection.k8sNamespace', {
                                        defaultValue: 'Namespace',
                                    })}
                                </label>
                                <Select
                                    value={formData.k8s_namespace || null}
                                    options={k8sNamespaces}
                                    onChange={handleInlineNamespaceChange}
                                    searchPlaceholder={t('common.search')}
                                    noResultsLabel={t('common.noResults')}
                                    placeholder={
                                        k8sNamespaces.length === 0
                                            ? t('k8sConnections.noNamespaces')
                                            : t('newConnection.chooseNamespace', {
                                                  defaultValue: 'Choose a namespace...',
                                              })
                                    }
                                />
                                {k8sDiscoveryErrors.namespaces && (
                                    <p role="alert" className="text-xs text-accent-error">
                                        {k8sDiscoveryErrors.namespaces}
                                    </p>
                                )}
                            </div>

                            <div className="flex gap-3">
                                <div className="flex flex-col gap-1 flex-1">
                                    <label className="text-[10px] uppercase font-semibold tracking-wider text-muted">
                                        {t('newConnection.k8sResourceType', {
                                            defaultValue: 'Resource Type',
                                        })}
                                    </label>
                                    <Select
                                        value={formData.k8s_resource_type || null}
                                        options={[...K8S_RESOURCE_TYPES]}
                                        labels={{
                                            service: t('k8sConnections.resourceTypeService'),
                                            pod: t('k8sConnections.resourceTypePod'),
                                            deployment: t('k8sConnections.resourceTypeDeployment'),
                                            replicaset: t('k8sConnections.resourceTypeReplicaSet'),
                                            statefulset: t(
                                                'k8sConnections.resourceTypeStatefulSet',
                                            ),
                                        }}
                                        onChange={handleInlineResourceTypeChange}
                                        placeholder={t('newConnection.k8sSelectType', {
                                            defaultValue: 'Select type...',
                                        })}
                                        searchable={false}
                                    />
                                </div>

                                <div className="flex flex-col gap-1 flex-1">
                                    <label className="text-[10px] uppercase font-semibold tracking-wider text-muted">
                                        {t('newConnection.k8sResourceName', {
                                            defaultValue: 'Resource Name',
                                        })}
                                    </label>
                                    <Select
                                        value={formData.k8s_resource_name || null}
                                        options={k8sResources}
                                        onChange={handleInlineResourceNameChange}
                                        searchPlaceholder={t('common.search')}
                                        noResultsLabel={t('common.noResults')}
                                        placeholder={
                                            k8sResources.length === 0
                                                ? t('k8sConnections.noResources')
                                                : t('newConnection.chooseResource', {
                                                      defaultValue: 'Choose a resource...',
                                                  })
                                        }
                                    />
                                    {k8sDiscoveryErrors.resources && (
                                        <p role="alert" className="text-xs text-accent-error">
                                            {k8sDiscoveryErrors.resources}
                                        </p>
                                    )}
                                </div>
                            </div>

                            <FieldInput
                                label={t('newConnection.k8sPort', {
                                    defaultValue: 'Container Port',
                                })}
                                value={effectiveK8sPort ?? ''}
                                type="number"
                                onChange={handleInlinePortChange}
                                placeholder={
                                    k8sDefaultPort != null ? String(k8sDefaultPort) : undefined
                                }
                            />
                        </div>
                    )}
                </div>
            )}
        </div>
    );

    // One exclusive choice: the tunnel flags are mutually exclusive in the
    // saved params, so a radio group replaces the per-tab enable checkboxes.
    const connectionRoute: 'direct' | 'ssh' | 'k8s' | 'ssm' = formData.ssh_enabled
        ? 'ssh'
        : formData.k8s_enabled
          ? 'k8s'
          : formData.ssm_enabled
            ? 'ssm'
            : 'direct';
    const selectConnectionRoute = (route: typeof connectionRoute) => {
        if (route === connectionRoute) return;
        dockerDetectSequenceRef.current += 1;
        setDockerDetect({status: 'idle'});
        if (route === 'ssh') return handleSshEnabledChange(true);
        if (route === 'k8s') return handleK8sEnabledChange(true);
        if (route === 'ssm') return handleSsmEnabledChange(true);
        // Direct turns off every tunnel: an older saved connection can have more
        // than one enabled, while the form shows only the first.
        if (formData.ssh_enabled) handleSshEnabledChange(false);
        if (formData.k8s_enabled) handleK8sEnabledChange(false);
        if (formData.ssm_enabled) handleSsmEnabledChange(false);
    };
    // Optional Docker container instead of host:port: on this machine for
    // Direct, on the SSH host for SSH.
    const dockerSection = (
        <div className="pt-3 border-t border-default space-y-2">
            <button
                type="button"
                aria-expanded={dockerSectionExpanded}
                aria-controls={dockerSectionId}
                onClick={() => setIsDockerSectionOpen(!dockerSectionExpanded)}
                className="flex items-center gap-1.5 text-xs font-semibold text-secondary hover:text-primary transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
            >
                {dockerSectionExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                {t('newConnection.docker')}
                {dockerTargetSet && !dockerSectionExpanded && (
                    <span className="font-normal text-muted">({dockerTargetSummary})</span>
                )}
            </button>
            {dockerSectionExpanded && (
                <div id={dockerSectionId} className="space-y-2">
                    <p className="text-[11px] text-muted">
                        {connectionRoute === 'ssh'
                            ? t('newConnection.dockerHintSsh')
                            : t('newConnection.dockerHintLocal')}
                    </p>
                    <div className="flex items-center gap-3">
                        <button
                            type="button"
                            onClick={detectDockerContainers}
                            disabled={dockerDetect.status === 'loading' || isActionPending}
                            className="flex items-center gap-2 px-3 py-1.5 rounded-md border border-strong bg-elevated text-xs font-medium text-secondary hover:text-primary hover:bg-surface-secondary transition-colors disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                        >
                            {dockerDetect.status === 'loading' ? (
                                <Loader2 size={13} className="animate-spin" />
                            ) : (
                                <Search size={13} />
                            )}
                            {t('newConnection.dockerDetect')}
                        </button>
                        {dockerDetect.status === 'done' && (
                            <p aria-live="polite" className="text-[11px] text-muted">
                                {t('newConnection.dockerDetectCount', {
                                    count: dockerDetect.containers.length,
                                })}
                            </p>
                        )}
                    </div>
                    {dockerDetect.status === 'error' && (
                        <p
                            role="alert"
                            className="text-xs text-accent-error flex items-start gap-1.5 break-words"
                        >
                            <AlertCircle size={12} className="shrink-0 mt-0.5" />
                            {dockerDetect.message}
                        </p>
                    )}
                    {dockerDetect.status === 'done' && dockerDetect.containers.length > 0 && (
                        <div className="relative">
                            <Search
                                size={13}
                                aria-hidden="true"
                                className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted"
                            />
                            <input
                                type="search"
                                autoFocus
                                aria-label={t('newConnection.dockerFilter')}
                                value={dockerFilter}
                                onChange={(e) => setDockerFilter(e.target.value)}
                                placeholder={t('newConnection.dockerFilter')}
                                className="w-full pl-8 pr-3 py-1.5 bg-base border border-strong rounded-md text-xs text-primary focus:border-focus focus:outline-none"
                            />
                        </div>
                    )}
                    {dockerDetect.status === 'done' &&
                        dockerDetect.containers.length > 0 &&
                        sortedDockerContainers.length === 0 && (
                            <p className="text-[11px] text-muted italic">
                                {t('newConnection.dockerNoMatch')}
                            </p>
                        )}
                    {dockerDetect.status === 'done' && sortedDockerContainers.length > 0 && (
                        <ul
                            aria-label={
                                formData.ssh_enabled
                                    ? t('newConnection.dockerDetected')
                                    : t('newConnection.dockerDetectedLocal')
                            }
                            className="max-h-48 overflow-y-auto border border-strong rounded-md divide-y divide-default"
                        >
                            {sortedDockerContainers.map((container) => {
                                const selected = isSelectedDockerContainer(container);
                                const matchesPort = container.ports.includes(Number(formData.port));
                                return (
                                    <li key={container.name}>
                                        <button
                                            type="button"
                                            aria-pressed={selected}
                                            onClick={() => selectDockerContainer(container)}
                                            className={clsx(
                                                'w-full text-left px-3 py-1.5 text-xs transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus',
                                                selected
                                                    ? 'bg-accent-primary/10 text-primary'
                                                    : 'text-secondary hover:bg-surface-secondary',
                                            )}
                                        >
                                            <span className="flex items-center gap-2">
                                                {selected && <Check size={12} />}
                                                <span className="font-medium text-primary">
                                                    {container.compose_service
                                                        ? `${container.compose_project ?? ''}/${container.compose_service}`
                                                        : container.name}
                                                </span>
                                                {matchesPort && (
                                                    <span className="px-1.5 rounded bg-accent-success/10 text-accent-success text-[10px]">
                                                        :{formData.port}
                                                    </span>
                                                )}
                                            </span>
                                            <span className="block text-[11px] text-muted truncate">
                                                {container.image}
                                                {container.ports.length > 0 &&
                                                    ` · ${container.ports.join(', ')}`}
                                                {container.networks.length > 0 &&
                                                    ` · ${container.networks.join(', ')}`}
                                            </span>
                                        </button>
                                    </li>
                                );
                            })}
                        </ul>
                    )}
                    <FieldInput
                        label={t('newConnection.dockerContainer')}
                        value={formData.docker_container}
                        onChange={(v) => updateSshField('docker_container', v || undefined)}
                        placeholder="myapp-postgres-1"
                    />
                    <div className="grid grid-cols-2 gap-3">
                        <FieldInput
                            label={t('newConnection.dockerComposeProject')}
                            value={formData.docker_compose_project}
                            onChange={(v) =>
                                updateSshField('docker_compose_project', v || undefined)
                            }
                            placeholder="myapp"
                        />
                        <FieldInput
                            label={t('newConnection.dockerComposeService')}
                            value={formData.docker_compose_service}
                            onChange={(v) =>
                                updateSshField('docker_compose_service', v || undefined)
                            }
                            placeholder="postgres"
                        />
                    </div>
                    {connectionRoute === 'ssh' ? (
                        <FieldInput
                            label={t('newConnection.dockerNetwork')}
                            value={formData.docker_network}
                            onChange={(v) => updateSshField('docker_network', v || undefined)}
                            placeholder={t('newConnection.dockerNetworkPlaceholder')}
                        />
                    ) : (
                        <fieldset className="space-y-1.5">
                            <legend className="text-[10px] uppercase font-semibold tracking-wider text-muted mb-1">
                                {t('newConnection.dockerRelay')}
                            </legend>
                            {(['exec', 'run'] as const).map((relay) => (
                                <label
                                    key={relay}
                                    className="flex items-start gap-2 cursor-pointer select-none text-xs text-secondary"
                                >
                                    <input
                                        type="radio"
                                        name="docker-relay"
                                        value={relay}
                                        checked={(formData.docker_relay ?? 'exec') === relay}
                                        onChange={() =>
                                            updateField(
                                                'docker_relay',
                                                relay === 'exec' ? undefined : relay,
                                            )
                                        }
                                        className="accent-accent-primary w-3.5 h-3.5 mt-0.5 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                                    />
                                    {relay === 'exec'
                                        ? t('newConnection.dockerRelayExec')
                                        : t('newConnection.dockerRelayRun')}
                                </label>
                            ))}
                        </fieldset>
                    )}
                    {dockerSelectorConflict && (
                        <p
                            role="alert"
                            className="text-[10px] text-accent-warning flex items-center gap-1"
                        >
                            <AlertCircle size={10} /> {t('newConnection.dockerSelectorConflict')}
                        </p>
                    )}
                </div>
            )}
        </div>
    );

    const connectionRouteSection = isNetworkDriver ? (
        <fieldset className="space-y-4 border-t border-default pt-4">
            <legend className="text-[10px] uppercase font-semibold tracking-wider text-muted mb-2">
                {t('newConnection.connectVia')}
            </legend>
            <div className="flex flex-wrap gap-x-5 gap-y-2">
                {(
                    [
                        ['direct', t('newConnection.connectDirect')],
                        ['ssh', 'SSH'],
                        ['k8s', 'Kubernetes'],
                        ['ssm', 'AWS SSM'],
                    ] as const
                ).map(([route, label]) => (
                    <label
                        key={route}
                        className="flex items-center gap-2 cursor-pointer select-none text-sm text-secondary"
                    >
                        <input
                            type="radio"
                            name="connection-route"
                            value={route}
                            checked={connectionRoute === route}
                            onChange={() => selectConnectionRoute(route)}
                            className="accent-accent-primary w-3.5 h-3.5"
                        />
                        {label}
                    </label>
                ))}
            </div>
            {connectionRoute === 'ssh'
                ? sshTabContent
                : connectionRoute === 'k8s'
                  ? k8sTabContent
                  : connectionRoute === 'ssm'
                    ? ssmTabContent
                    : null}
            {/* A Docker target runs the Docker CLI, which the web UI reserves for local administrators. */}
            {localAdmin &&
                (connectionRoute === 'direct' || connectionRoute === 'ssh') &&
                dockerSection}
        </fieldset>
    ) : null;
    return (
        <Modal
            isOpen={isOpen}
            onClose={handleClose}
            fullScreenOnCompact
            overlayClassName="fixed inset-0 bg-black/60 flex items-center justify-center z-[100] backdrop-blur-sm"
        >
            <fieldset
                role="dialog"
                aria-modal="true"
                aria-labelledby={dialogTitleId}
                disabled={isPersistencePending}
                aria-busy={isPersistencePending}
                className={clsx(
                    'bg-elevated border border-strong rounded-xl shadow-2xl w-[900px] max-w-[92vw] h-[min(760px,90vh)] flex flex-col overflow-hidden p-0 m-0 min-w-0',
                    isPersistencePending && 'pointer-events-none',
                )}
            >
                {/* ── Top bar: step-aware title / name + progress + close ── */}
                <div className="flex flex-wrap items-center gap-2 sm:gap-3 px-5 max-md:px-3 py-3 border-b border-default bg-base shrink-0">
                    {step === 'form' && activeDriverNotInstalled ? (
                        /* Install gate: there is no connection to name or classify yet,
               so the header shows a plain title instead of name/environment. */
                        <h2
                            id={dialogTitleId}
                            className="flex-1 truncate text-base font-semibold text-primary"
                        >
                            {t('connectionCatalogue.installTitle', {
                                defaultValue: 'Install driver',
                            })}
                        </h2>
                    ) : step === 'form' && isNewPluginSetup ? (
                        <h2
                            id={dialogTitleId}
                            className="flex-1 truncate text-base font-semibold text-primary"
                        >
                            {activeDriver?.name ?? driver}
                        </h2>
                    ) : step === 'form' ? (
                        <>
                            <div
                                className="w-2 h-2 rounded-full shrink-0"
                                style={getDriverColorStyle(activeDriver)}
                            />
                            <input
                                ref={nameInputRef}
                                type="text"
                                value={name}
                                onChange={(e) => {
                                    setName(e.target.value);
                                    if (nameError) setNameError(false);
                                }}
                                placeholder={t('newConnection.namePlaceholder')}
                                autoFocus={!promptForPassword}
                                autoCorrect="off"
                                autoCapitalize="off"
                                autoComplete="off"
                                spellCheck={false}
                                className={clsx(
                                    'flex-1 bg-transparent text-base font-semibold outline-none',
                                    nameError
                                        ? 'text-accent-error placeholder:text-accent-error/60'
                                        : 'text-primary placeholder:text-muted/50',
                                )}
                            />
                            {/* An input has no text content, so label the dialog with a hidden heading. */}
                            <h2 id={dialogTitleId} className="sr-only">
                                {isEditing
                                    ? t('newConnection.titleEdit')
                                    : t('newConnection.titleNew')}
                            </h2>
                        </>
                    ) : (
                        <h2
                            id={dialogTitleId}
                            className="flex-1 truncate text-base font-semibold text-primary"
                        >
                            {pendingGroup
                                ? t('newConnection.selectDriverTitle', {
                                      defaultValue: 'Select a driver',
                                  })
                                : t('newConnection.chooseTitle', {
                                      defaultValue: 'Choose a database',
                                  })}
                        </h2>
                    )}

                    {step === 'form' && !activeDriverNotInstalled && !isNewPluginSetup && (
                        <>
                            <EnvironmentSelect value={environment} onChange={setEnvironment} />
                            <span className="text-xs text-muted bg-surface-secondary px-2 py-0.5 rounded-full font-medium capitalize">
                                {activeDriver?.name ?? driver}
                            </span>
                        </>
                    )}

                    {/* Progress indicator (new connection only) */}
                    {!isEditing && (
                        <div className="hidden items-center gap-2 shrink-0 sm:flex">
                            <span
                                className={clsx(
                                    'flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium transition-colors',
                                    step === 'catalogue'
                                        ? 'bg-accent-primary/15 text-accent'
                                        : 'text-secondary',
                                )}
                            >
                                <span
                                    className={clsx(
                                        'flex h-4 w-4 items-center justify-center rounded-full text-[9px] font-bold',
                                        step === 'catalogue'
                                            ? 'bg-accent-primary text-inverse'
                                            : 'bg-accent-success/80 text-on-accent-success',
                                    )}
                                >
                                    {step === 'catalogue' ? '1' : <Check size={10} />}
                                </span>
                                {t('newConnection.stepChoose', {defaultValue: 'Choose'})}
                            </span>
                            <span className="h-px w-4 bg-default" />
                            <span
                                className={clsx(
                                    'flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium transition-colors',
                                    step === 'form'
                                        ? 'bg-accent-primary/15 text-accent'
                                        : 'text-muted',
                                )}
                            >
                                <span
                                    className={clsx(
                                        'flex h-4 w-4 items-center justify-center rounded-full text-[9px] font-bold',
                                        step === 'form'
                                            ? 'bg-accent-primary text-inverse'
                                            : 'bg-surface-secondary text-muted',
                                    )}
                                >
                                    2
                                </span>
                                {t('newConnection.stepConfigure', {defaultValue: 'Configure'})}
                            </span>
                        </div>
                    )}
                    <button
                        onClick={handleClose}
                        className="p-1.5 text-muted hover:text-primary hover:bg-surface-secondary rounded-md transition-colors cursor-pointer"
                    >
                        <X size={16} />
                    </button>
                </div>

                {/* ── Main body ── */}
                {step === 'catalogue' ? (
                    pendingGroup ? (
                        <DriverVersionPicker
                            group={pendingGroup}
                            onChoose={(d) => goToForm(d)}
                            onBack={() => setPendingGroup(null)}
                        />
                    ) : (
                        <ConnectionCatalogue
                            groups={catalogue.groups}
                            facets={catalogue.facets}
                            loading={catalogue.loading}
                            registryOffline={catalogue.registryOffline}
                            onSelect={handleEngineSelect}
                        />
                    )
                ) : activeDriverNotInstalled && activeCatalogueDriver ? (
                    /* ── install gate: selected driver isn't installed yet ── */
                    <InstallGate
                        driver={activeCatalogueDriver}
                        status={installStatus}
                        error={installError}
                        onInstall={(slug, version) => void installDriver(slug, version)}
                        onBack={() => setStep('catalogue')}
                    />
                ) : (
                    /* ── form step: driver identity header + tabbed form ── */
                    <div className="flex flex-1 min-h-0 flex-col">
                        {/* Driver identity header */}
                        <div className="flex items-center gap-3 border-b border-default bg-base/40 px-5 py-3">
                            <span
                                className="flex h-11 w-11 shrink-0 items-center justify-center overflow-hidden rounded-xl shadow-sm"
                                style={{backgroundColor: `${driverAccent}1f`, color: driverAccent}}
                            >
                                {renderDriverGlyph(22)}
                            </span>
                            <div className="min-w-0">
                                <div className="flex items-center gap-2">
                                    <h3 className="truncate text-sm font-semibold capitalize text-primary">
                                        {activeDriver?.name ?? driver}
                                    </h3>
                                    {activeCatalogueDriver?.verified && (
                                        <span
                                            className="flex items-center text-accent"
                                            title="Verified"
                                        >
                                            <ShieldCheck size={14} />
                                            <span className="sr-only">Verified</span>
                                        </span>
                                    )}
                                    {activeDriver && activeDriver.is_builtin !== true && (
                                        <span className="rounded-full bg-surface-secondary px-1.5 py-0.5 text-[10px] font-medium text-muted">
                                            v{activeDriver.version}
                                        </span>
                                    )}
                                </div>
                                <div className="mt-1 flex flex-wrap items-center gap-1.5">
                                    {(activeCatalogueDriver?.paradigms ?? []).map((p) => (
                                        <span
                                            key={p}
                                            className="rounded px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide"
                                            style={{
                                                backgroundColor: `${paradigmAccent(p)}1f`,
                                                color: paradigmAccent(p),
                                            }}
                                        >
                                            {p}
                                        </span>
                                    ))}
                                    {activeDriver?.description && (
                                        <span className="truncate text-[11px] text-muted">
                                            {activeDriver.description}
                                        </span>
                                    )}
                                </div>
                            </div>
                            {!isEditing && (
                                <button
                                    type="button"
                                    onClick={() => setStep('catalogue')}
                                    className="ml-auto flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md border border-strong bg-elevated px-3 py-1.5 text-xs font-medium text-secondary transition-colors hover:bg-surface-secondary hover:text-primary"
                                >
                                    <ArrowLeft size={12} />
                                    {t('newConnection.changeDatabase', {
                                        defaultValue: 'Change database',
                                    })}
                                </button>
                            )}
                        </div>

                        {/* Tab bar */}
                        {!isNewPluginSetup && (
                            <div className="relative">
                                <div
                                    ref={tabBarRef}
                                    onScroll={updateTabFade}
                                    style={{
                                        maskImage:
                                            tabFade.left || tabFade.right
                                                ? `linear-gradient(to right, ${tabFade.left ? 'transparent' : 'black'}, black 28px, black calc(100% - 28px), ${tabFade.right ? 'transparent' : 'black'})`
                                                : undefined,
                                        WebkitMaskImage:
                                            tabFade.left || tabFade.right
                                                ? `linear-gradient(to right, ${tabFade.left ? 'transparent' : 'black'}, black 28px, black calc(100% - 28px), ${tabFade.right ? 'transparent' : 'black'})`
                                                : undefined,
                                    }}
                                    className="flex items-center border-b border-default px-5 bg-base/50 overflow-x-auto no-scrollbar scroll-smooth"
                                >
                                    {(
                                        [
                                            {
                                                id: 'general',
                                                label: t('newConnection.general', {
                                                    defaultValue: 'General',
                                                }),
                                            },
                                            ...(isOptedInMultiDb
                                                ? [
                                                      {
                                                          id: 'databases',
                                                          label: t('newConnection.selectDatabases'),
                                                      },
                                                  ]
                                                : []),
                                            ...(activeDriver?.capabilities?.supports_ssl &&
                                            isNetworkDriver
                                                ? [{id: 'ssl', label: 'SSL'}]
                                                : []),
                                            {
                                                id: 'advanced',
                                                label: t('newConnection.advanced', {
                                                    defaultValue: 'Advanced',
                                                }),
                                            },
                                            {
                                                id: 'appearance',
                                                label: t('newConnection.appearance', {
                                                    defaultValue: 'Appearance',
                                                }),
                                            },
                                            // Masking overrides are keyed by the saved connection id,
                                            // so the Privacy tab only exists when editing.
                                            ...(isEditing
                                                ? [{id: 'privacy', label: t('settings.privacy')}]
                                                : []),
                                        ] as {
                                            id:
                                                | 'general'
                                                | 'databases'
                                                | 'ssl'
                                                | 'advanced'
                                                | 'appearance'
                                                | 'privacy';
                                            label: string;
                                        }[]
                                    )
                                        .filter(
                                            (tab) =>
                                                !hasPluginSetup ||
                                                ['general', 'appearance', 'privacy'].includes(
                                                    tab.id,
                                                ) ||
                                                (tab.id === 'advanced' && localAdmin),
                                        )
                                        .map((tab) => (
                                            <button
                                                key={tab.id}
                                                data-active={activeTab === tab.id}
                                                onClick={() => setActiveTab(tab.id)}
                                                className={clsx(
                                                    'cursor-pointer flex-shrink-0 whitespace-nowrap px-4 py-2.5 text-xs font-semibold uppercase tracking-wider transition-colors border-b-2 -mb-px',
                                                    activeTab === tab.id
                                                        ? 'border-accent-primary text-accent'
                                                        : 'border-transparent text-muted hover:text-secondary',
                                                )}
                                            >
                                                {tab.label}
                                                {tab.id === 'databases' &&
                                                    !loadAllDatabases &&
                                                    selectedDatabasesState.length > 0 && (
                                                        <span className="ml-1.5 text-[9px] bg-accent-primary/20 text-accent px-1.5 py-0.5 rounded-full">
                                                            {selectedDatabasesState.length}
                                                        </span>
                                                    )}
                                                {tab.id === 'databases' &&
                                                    databasesTabError &&
                                                    selectedDatabasesState.length === 0 && (
                                                        <span className="ml-1.5 inline-block w-1.5 h-1.5 rounded-full bg-accent-error" />
                                                    )}
                                                {tab.id === 'general' &&
                                                    sshTabError &&
                                                    formData.ssh_enabled && (
                                                        <span className="ml-1.5 inline-block w-1.5 h-1.5 rounded-full bg-accent-error" />
                                                    )}
                                            </button>
                                        ))}
                                </div>
                                {tabFade.left && (
                                    <button
                                        type="button"
                                        aria-label={t('newConnection.scrollTabsLeft', {
                                            defaultValue: 'Scroll tabs left',
                                        })}
                                        onClick={() => scrollTabs(-1)}
                                        className="absolute left-1 top-1/2 -translate-y-1/2 z-10 flex items-center justify-center w-6 h-6 rounded-full bg-elevated text-muted shadow ring-1 ring-default hover:text-primary transition-colors"
                                    >
                                        <ChevronLeft size={14} />
                                    </button>
                                )}
                                {tabFade.right && (
                                    <button
                                        type="button"
                                        aria-label={t('newConnection.scrollTabsRight', {
                                            defaultValue: 'Scroll tabs right',
                                        })}
                                        onClick={() => scrollTabs(1)}
                                        className="absolute right-1 top-1/2 -translate-y-1/2 z-10 flex items-center justify-center w-6 h-6 rounded-full bg-elevated text-muted shadow ring-1 ring-default hover:text-primary transition-colors"
                                    >
                                        <ChevronRight size={14} />
                                    </button>
                                )}
                            </div>
                        )}

                        {/* Tab content */}
                        <div className="flex-1 min-h-0 overflow-y-auto p-5 max-md:p-3">
                            {hasPluginSetup && (isNewPluginSetup || activeTab === 'general') ? (
                                <SlotAnchor
                                    name="connection-modal.setup"
                                    context={setupSlotContext}
                                    pluginId={driver}
                                    fallback={
                                        <p role="status" className="text-sm text-secondary">
                                            {t('pluginWorkspace.unavailable')}
                                        </p>
                                    }
                                />
                            ) : activeTab === 'general' ? (
                                <div className="space-y-4">
                                    {generalTabContent}
                                    {connectionRouteSection}
                                </div>
                            ) : activeTab === 'databases' ? (
                                databasesTabContent
                            ) : activeTab === 'ssl' ? (
                                sslTabContent
                            ) : activeTab === 'advanced' ? (
                                hasPluginSetup ? (
                                    <div className="space-y-4">
                                        {transactionModeField}
                                        {mcpApprovalField}
                                    </div>
                                ) : (
                                    advancedTabContent
                                )
                            ) : activeTab === 'privacy' ? (
                                privacyTabContent
                            ) : (
                                appearanceTabContent
                            )}
                        </div>
                    </div>
                )}

                {/* ── Footer: test status + actions (form step only) ── */}
                {step === 'form' && !activeDriverNotInstalled && !isNewPluginSetup && (
                    <div className="border-t border-default bg-base shrink-0">
                        <div className="px-5 max-md:px-3 py-3 flex flex-wrap items-center gap-2 sm:gap-3">
                            {/* Test button */}
                            {!hasPluginSetup && (
                                <button
                                    onClick={testConnection}
                                    disabled={
                                        isActionPending ||
                                        status === 'testing' ||
                                        status === 'saving'
                                    }
                                    className={clsx(
                                        'flex items-center gap-2 px-3 py-1.5 rounded-md border text-sm font-medium transition-colors disabled:opacity-50',
                                        testResult === 'success'
                                            ? 'border-accent-success/50 bg-accent-success/10 text-accent-success'
                                            : testResult === 'error'
                                              ? 'border-accent-error/50 bg-accent-error/10 text-accent-error'
                                              : 'border-strong bg-elevated text-secondary hover:text-primary hover:bg-surface-secondary',
                                    )}
                                >
                                    {status === 'testing' ? (
                                        <Loader2 size={14} className="animate-spin" />
                                    ) : testResult === 'success' ? (
                                        <Check size={14} />
                                    ) : testResult === 'error' ? (
                                        <XCircle size={14} />
                                    ) : (
                                        <Plug size={14} />
                                    )}
                                    {t('newConnection.testConnection')}
                                </button>
                            )}

                            {/* Stop button (only while a test is running) */}
                            {status === 'testing' && (
                                <button
                                    type="button"
                                    onClick={cancelTest}
                                    className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-strong bg-elevated text-sm font-medium text-secondary hover:text-accent-error hover:border-accent-error/50 transition-colors"
                                >
                                    <Square size={11} />
                                    {t('newConnection.stopTest')}
                                </button>
                            )}

                            {/* Compact error / live progress / status message */}
                            {errorFeedback ? (
                                <div
                                    role="alert"
                                    className="flex-1 min-w-0 flex items-center gap-2 text-xs text-accent-error"
                                >
                                    <AlertCircle size={13} className="shrink-0" />
                                    <span className="truncate">{t(errorFeedback.summaryKey)}</span>
                                    <button
                                        type="button"
                                        onClick={() => setIsDiagnosticsOpen(true)}
                                        className="shrink-0 underline underline-offset-2 hover:text-accent-error transition-colors"
                                    >
                                        {t('common.showDetails')}
                                    </button>
                                </div>
                            ) : (
                                <div className="flex-1 min-w-0 flex items-center gap-2">
                                    <p
                                        aria-live="polite"
                                        aria-atomic="true"
                                        className={clsx(
                                            'flex-1 min-w-0 text-xs truncate',
                                            testResult === 'success'
                                                ? 'text-accent-success'
                                                : status === 'testing'
                                                  ? 'text-secondary'
                                                  : 'text-accent-error',
                                        )}
                                    >
                                        {status === 'testing' && liveTestStep
                                            ? `${t(testStepLabelKey(liveTestStep), {
                                                  defaultValue: liveTestStep.step,
                                              })}${liveTestStep.detail ? ` (${liveTestStep.detail})` : ''}`
                                            : (message ?? '')}
                                    </p>
                                    {status !== 'testing' && testLog.length > 0 && (
                                        <button
                                            type="button"
                                            onClick={() => setIsDiagnosticsOpen(true)}
                                            className="shrink-0 text-xs text-muted hover:text-secondary underline underline-offset-2 transition-colors"
                                        >
                                            {t('connectionTest.showLog')}
                                        </button>
                                    )}
                                </div>
                            )}

                            {/* Cancel + Save */}
                            <div className="flex items-center gap-2">
                                <button
                                    onClick={handleClose}
                                    className="px-3 py-1.5 text-sm text-secondary hover:text-primary hover:bg-surface-secondary rounded-md border border-strong transition-colors"
                                >
                                    {t('common.cancel')}
                                </button>
                                <button
                                    onClick={saveConnection}
                                    disabled={isActionPending || status === 'saving'}
                                    className="flex items-center gap-1.5 px-4 py-1.5 bg-accent-primary hover:bg-accent-primary/90 disabled:opacity-50 text-inverse rounded-md text-sm font-medium transition-colors"
                                >
                                    {status === 'saving' && (
                                        <Loader2 size={14} className="animate-spin" />
                                    )}
                                    {t('newConnection.save')}
                                </button>
                            </div>
                        </div>
                    </div>
                )}
            </fieldset>

            {/* SSH Management Modal */}
            <SshConnectionsModal
                isOpen={isSshModalOpen}
                onClose={async () => {
                    setIsSshModalOpen(false);
                    await loadSshConnectionsList();
                }}
            />
            {localAdmin && (
                <CredentialProfilesModal
                    isOpen={isCredentialProfilesModalOpen}
                    onClose={async () => {
                        setIsCredentialProfilesModalOpen(false);
                        await loadCredentialProfilesList();
                    }}
                    onProfilesChanged={() => void loadCredentialProfilesList()}
                />
            )}
            <K8sConnectionsModal
                isOpen={isK8sModalOpen}
                onClose={async () => {
                    setIsK8sModalOpen(false);
                    await loadK8sConnectionsList();
                }}
                defaultPort={k8sDefaultPort}
            />
            <ConnectionDiagnosticsModal
                isOpen={isDiagnosticsOpen}
                onClose={() => setIsDiagnosticsOpen(false)}
                error={errorFeedback}
                log={testLog}
            />
            <ConnectionDiagnosticsModal
                isOpen={isSshDiagnosticsOpen}
                onClose={() => setIsSshDiagnosticsOpen(false)}
                error={sshTestError}
                log={sshTestLog}
            />
        </Modal>
    );
};
