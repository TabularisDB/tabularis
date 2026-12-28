/**
 * @tabularis/plugin-api
 *
 * Public API surface for Tabularis plugin UI extensions.
 * Plugin bundles import hooks and the `defineSlot` helper from this package;
 * the Tabularis host injects the runtime implementation at load time.
 */

export {
    usePluginQuery,
    usePluginRpc,
    usePluginAccount,
    usePluginWorkspace,
    usePluginConnection,
    usePluginToast,
    usePluginSetting,
    usePluginTranslation,
    usePluginModal,
    usePluginTheme,
    openUrl,
    copyText,
    saveFile,
    exchangeGoogleOAuthToken,
    publishPluginEvent,
    usePluginEvent,
} from './hooks';

export {getHost, assertHostCompat} from './host';

export {API_VERSION, MIN_HOST_VERSION} from './version';

export {defineSlot} from './slots';
export {defineDecoration} from './decorations';

export type {
    SlotName,
    SlotContext,
    SlotComponentProps,
    SlotContextMap,
    PluginSecretFieldState,
    TypedSlotProps,
    UIExtensionDeclaration,
} from './slots';

export type {
    ColumnDecorationSlotName,
    DecorationSlotName,
    DecorationContextMap,
    TableDecorationContext,
    ColumnDecorationContext,
    DecorationResult,
    DecorationResolver,
    DecorationDefinition,
} from './decorations';

export type {
    PluginModalOptions,
    PluginConfig,
    ThemeColors,
    PluginQueryResult,
    GoogleOAuthTokenRequest,
    GoogleOAuthTokenResponse,
    PluginSaveFileOptions,
    PluginTranslator,
    TabularisHostApi,
    UsePluginQueryReturn,
    UsePluginRpcReturn,
    UsePluginAccountReturn,
    PluginAccountImportResult,
    UsePluginConnectionReturn,
    UsePluginToastReturn,
    UsePluginSettingReturn,
    UsePluginModalReturn,
    UsePluginThemeReturn,
} from './types';

export {
    PluginConnectionAction,
    PluginWorkspaceShell,
    PluginExplorerSection,
    PluginDataGrid,
    PluginResourceList,
    PluginCodeEditor,
    PluginSelect,
} from './components';
export type {
    PluginConnectionActionProps,
    PluginExplorerSectionProps,
    PluginDataGridProps,
    PluginResourceListProps,
    PluginCodeEditorProps,
    PluginSelectProps,
    PluginWorkspaceShellProps,
    OpenPluginWorkspaceOptions,
    UsePluginWorkspaceReturn,
} from './types';
