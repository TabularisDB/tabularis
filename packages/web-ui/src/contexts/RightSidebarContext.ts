import {createContext, type MutableRefObject} from 'react';

export type RightSidebarPanel = 'row-editor' | null;

export interface RowEditorPanelData {
    /** Identifies the grid that owns the editor in a multi-result or split view. */
    owner?: string;
    /** Original serialized primary key, or tempId for a pending insertion. */
    recordKey?: string;
    readOnly?: boolean;
    extensionsEnabled?: boolean;
    /** Keep the touch form and its explicit draft controls until the editor closes. */
    touchMode?: boolean;
    returnFocusTo?: () => HTMLElement | null;
    rowData: Record<string, unknown>;
    originalRowData?: Record<string, unknown>;
    rowIndex: number;
    focusField?: string;
    /** Incremented to re-trigger focus even when focusField value is the same */
    focusTrigger?: number;
    isInsertion: boolean;
    columns: Array<{
        name: string;
        type?: string;
        booleanType?: string;
        characterMaximumLength?: number;
        isGenerated?: boolean;
    }>;
    autoIncrementColumns?: string[];
    defaultValueColumns?: string[];
    nullableColumns?: string[];
    detectJsonInTextColumns?: boolean;
    connectionId?: string | null;
    tableName?: string | null;
    pkColumns?: string[] | null;
    schema?: string | null;
    database?: string | null;
}

export interface RightSidebarContextValue {
    isOpen: boolean;
    activePanel: RightSidebarPanel;
    rowEditorData: RowEditorPanelData | null;
    isPinned: boolean;
    hasDraft: boolean;
    // Stable action refs — identity never changes
    openRowEditor: (data: RowEditorPanelData) => void;
    updateRowEditorData: (data: Partial<RowEditorPanelData>) => void;
    close: () => void;
    toggle: () => void;
    setActivePanel: (panel: RightSidebarPanel) => void;
    togglePin: () => void;
    setHasDraft: (hasDraft: boolean) => void;
    // Returns whether the owning grid accepted the field into its pending changes.
    onChangeRef: MutableRefObject<((colName: string, value: unknown) => boolean) | null>;
}

export const RightSidebarContext = createContext<RightSidebarContextValue | undefined>(undefined);
