import type {ComponentType} from 'react';
import type {DecorationSlotName} from './pluginDecorations';

/**
 * All built-in slot locations where plugins can inject UI.
 */
export type SlotName =
    | 'row-edit-modal.field.after'
    | 'row-edit-modal.footer.before'
    | 'row-editor-sidebar.field.after'
    | 'row-editor-sidebar.header.actions'
    | 'data-grid.toolbar.actions'
    | 'data-grid.context-menu.items'
    | 'sidebar.footer.actions'
    | 'connections.actions'
    | 'explorer.services'
    | 'explorer.connection.actions'
    | 'explorer.view.context-menu.items'
    | 'explorer.table.context-menu.items'
    | 'editor.workspace.content'
    | 'settings.plugin.actions'
    | 'settings.plugin.before_settings'
    | 'connection-modal.actions'
    | 'connection-modal.setup'
    | 'connection-modal.connection_content'
    | 'connection-modal.extra_fields';

/**
 * Set of all valid slot names derived from the SlotName union.
 * Single source of truth — import this instead of redefining locally.
 */
export const VALID_SLOTS: ReadonlySet<string> = new Set<SlotName>([
    'row-edit-modal.field.after',
    'row-edit-modal.footer.before',
    'row-editor-sidebar.field.after',
    'row-editor-sidebar.header.actions',
    'data-grid.toolbar.actions',
    'data-grid.context-menu.items',
    'sidebar.footer.actions',
    'connections.actions',
    'explorer.services',
    'explorer.connection.actions',
    'explorer.view.context-menu.items',
    'explorer.table.context-menu.items',
    'editor.workspace.content',
    'settings.plugin.actions',
    'settings.plugin.before_settings',
    'connection-modal.actions',
    'connection-modal.setup',
    'connection-modal.connection_content',
    'connection-modal.extra_fields',
]);

/**
 * Context data provided to every slot component via props.
 */
export interface SlotContext {
    /** Active connection identifier */
    connectionId?: string | null;
    /** Current table name */
    tableName?: string | null;
    /** Active schema name */
    schema?: string | null;
    /** Active driver identifier (e.g. "postgres", "mysql") */
    driver?: string | null;
    /** Current row data (for row-level slots) */
    rowData?: Record<string, unknown>;
    /** Column name (for field-level or context-menu slots) */
    columnName?: string;
    /** Row index (for row-level slots) */
    rowIndex?: number;
    /** Whether the row is a new insertion */
    isInsertion?: boolean;
    /** Plugin identifier for the target plugin (settings slot) */
    targetPluginId?: string;
    /** Arbitrary extra data a host component provides */
    [key: string]: unknown;
}

/**
 * Standard props every slot component receives.
 */
export interface SlotComponentProps {
    /** The slot context data from the host component */
    context: SlotContext;
    /** The plugin that owns this component */
    pluginId: string;
}

export interface PluginSecretFieldState {
    /** Value typed during this modal session. Stored values are never exposed. */
    value: string;
    /** Whether the connection had a value in the OS keychain when editing began. */
    hasStoredValue: boolean;
    /** Whether this modal will set (non-empty value) or clear (empty value) it on save. */
    dirty: boolean;
}

/**
 * A UI contribution registered by a plugin.
 */
export interface SlotContribution {
    /** Plugin identifier */
    pluginId: string;
    /** Target slot name */
    slot: SlotName;
    /** React component to render */
    component: ComponentType<SlotComponentProps>;
    /** Ordering weight (lower = earlier). Defaults to 100. */
    order?: number;
    /** Optional predicate to conditionally show the component */
    when?: (context: SlotContext) => boolean;
}

/**
 * Manifest-level UI extension declaration.
 */
export interface UIExtensionDeclaration {
    /** Target slot name */
    slot: SlotName | DecorationSlotName;
    /** Module path relative to the plugin package (e.g. "./ui/MyComponent.tsx") */
    module: string;
    /** Ordering weight */
    order?: number;
    /** If set, the contribution is only active when context.driver matches this value */
    driver?: string;
    /** @tabularis/plugin-api version used to build the bundle */
    api_version?: string;
}

type ExplorerMenuContext<T extends 'view' | 'table'> = {
    connectionId: string;
    driver: string;
    schema: string | null;
    database: string | null;
    objectName: string;
    objectType: T;
    /** Dismiss the menu when the action is complete. */
    onClose: () => void;
};

/**
 * Required context keys the host must pass for each slot, mirroring
 * `SlotContextMap` in `packages/plugin-api/src/slots.ts`. Values may be null
 * when no connection/table is active; keys must still be present so the
 * manifest `driver` filter (`ctx.driver === entry.driver`) can evaluate.
 *
 * Keep this map aligned with the SDK `SlotContextMap`. A type-level check in
 * `SlotAnchor` uses these requirements for the slots listed here.
 */
export type HostSlotContextRequirements = {
    'connection-modal.actions': {
        driver: string;
        connectionName: string;
        onConnectionCreated: () => void | Promise<void>;
    };
    'connection-modal.setup': {
        driver: string;
        connectionId: string | null;
        isEditing: boolean;
        onConnectionCreated: () => void | Promise<void>;
        onClose: () => void;
    };
    'connections.actions': {onConnectionCreated: () => void | Promise<void>};
    'editor.workspace.content': {
        pluginId: string;
        workspaceId: string;
        connectionId: string;
        driver: string | null;
        schema: string | null;
        connectionName?: string | null;
    };
    'explorer.connection.actions': {
        connectionId: string | null;
        connectionName: string | null;
        driver: string | null;
        schema: string | null;
    };
    'explorer.view.context-menu.items': ExplorerMenuContext<'view'>;
    'explorer.table.context-menu.items': ExplorerMenuContext<'table'>;
    'explorer.services': {
        connectionId: string | null;
        connectionName: string | null;
        driver: string | null;
        schema: string | null;
    };
    'data-grid.toolbar.actions': {
        connectionId: string | null;
        tableName: string | null;
        schema: string | null;
        driver: string | null;
    };
    'sidebar.footer.actions': {
        connectionId: string | null;
        driver: string | null;
    };
    'row-editor-sidebar.header.actions': {
        connectionId: string | null;
        tableName: string | null;
        schema: string | null;
        driver: string | null;
        rowData: Record<string, unknown>;
        rowIndex: number;
    };
    'row-editor-sidebar.field.after': {
        connectionId: string | null;
        tableName: string | null;
        schema: string | null;
        driver: string | null;
        columnName: string;
        rowData: Record<string, unknown>;
        rowIndex: number;
    };
    'data-grid.context-menu.items': {
        connectionId: string | null;
        tableName: string | null;
        schema: string | null;
        driver: string | null;
        columnName: string;
        rowIndex: number;
        rowData?: Record<string, unknown>;
    };
    'connection-modal.connection_content': {
        driver: string;
        database: string;
        connectionName: string;
        onDatabaseChange: (value: string) => void;
    };
    'connection-modal.extra_fields': {
        driver: string;
        extra: Record<string, string>;
        setExtraField: (key: string, value: string) => void;
        credentialFieldsHidden: boolean;
        setCredentialFieldsHidden: (hidden: boolean) => void;
        secretFields: Record<string, PluginSecretFieldState>;
        setSecretField: (key: string, value: string) => void;
    };
};

/** Context prop type for a given slot: required keys when known, else loose SlotContext. */
export type SlotAnchorContext<S extends SlotName> = S extends keyof HostSlotContextRequirements
    ? HostSlotContextRequirements[S] & SlotContext
    : SlotContext;
