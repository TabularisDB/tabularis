import {useContext, useId, useMemo, useState} from 'react';
import {useTranslation} from 'react-i18next';
import {ArrowDownAZ, ChevronsDownUp, ChevronsUpDown, ExternalLink, Search} from 'lucide-react';
import {usePlatformCapabilities} from '@/hooks/usePlatformCapabilities';
import {
    JsonEditor,
    defaultTheme,
    githubDarkTheme,
    githubLightTheme,
    type CustomNodeDefinition,
    type CustomNodeProps,
    type ExternalTriggers,
    type JsonData,
    type Theme as JerTheme,
} from 'json-edit-react';
import {ThemeContext} from '@/contexts/ThemeContext';
import type {Theme} from '@/types/theme';
import {
    JSON_TREE_EXPAND_LEVELS,
    buildCollapseTrigger,
    buildExpandToLevelTrigger,
    compareJsonKeys,
    hasCollapsibleNodes,
} from '@/utils/jsonTree';
import {isColorString, isLinkString} from '@/utils/jsonValueDecorators';

export interface JsonTreeViewProps {
    value: unknown;
    onChange?: (next: unknown) => void;
    readOnly?: boolean;
    searchQuery?: string;
    onCopy?: (text: string) => void;
    /**
     * When true, the root becomes a flex column that fills its parent height
     * and the tree area scrolls internally. Use for tall containers like the
     * JsonViewerPage. Default (false) keeps the natural, content-sized layout
     * used by the row-editor sidebar.
     */
    fillHeight?: boolean;
}

function isThemeDark(theme: Theme | undefined): boolean {
    if (!theme) return true;
    return theme.monacoTheme.base !== 'vs';
}

function buildTheme(theme: Theme | undefined): JerTheme {
    if (!theme) return defaultTheme;
    const base = isThemeDark(theme) ? githubDarkTheme : githubLightTheme;
    const {colors, typography} = theme;
    return {
        ...base,
        styles: {
            ...base.styles,
            container: {
                backgroundColor: colors.bg.base,
                color: colors.text.primary,
                border: `1px solid ${colors.border.strong}`,
                borderRadius: theme.layout.borderRadius.base,
                fontFamily: typography.fontFamily.mono,
                padding: `${theme.layout.spacing.sm} ${theme.layout.spacing.base}`,
            },
            property: {color: colors.text.secondary},
            string: {color: colors.semantic.string},
            number: {color: colors.semantic.number},
            boolean: {color: colors.semantic.boolean},
            null: {color: colors.semantic.null},
            bracket: {color: colors.text.muted},
            itemCount: {color: colors.text.muted},
            input: {
                backgroundColor: colors.bg.elevated,
                color: colors.text.primary,
                border: `1px solid ${colors.border.strong}`,
                borderRadius: theme.layout.borderRadius.sm,
                padding: `${theme.layout.spacing.xs} ${theme.layout.spacing.sm}`,
                fontFamily: typography.fontFamily.mono,
                outline: 'none',
                minWidth: '12rem',
            },
            inputHighlight: {
                backgroundColor: colors.bg.elevated,
                border: `1px solid ${colors.border.focus}`,
                boxShadow: `0 0 0 2px ${colors.border.focus}33`,
            },
            iconEdit: {color: colors.text.muted},
            iconCopy: {color: colors.text.muted},
            iconOk: {color: colors.accent.success},
            iconCancel: {color: colors.accent.error},
            error: {color: colors.accent.error},
        },
    };
}

const LinkNode: React.FC<CustomNodeProps> = ({value, originalNode}) => {
    const {t} = useTranslation();
    const platform = usePlatformCapabilities();
    const url = typeof value === 'string' ? value.trim() : '';

    const handleOpen = async (e: React.MouseEvent) => {
        e.stopPropagation();
        try {
            await platform.openExternalUrl(url);
        } catch (err) {
            console.error('Failed to open URL:', err);
        }
    };

    return (
        <span className="inline-flex items-center gap-1.5 flex-wrap">
            {originalNode}
            <button
                type="button"
                onClick={handleOpen}
                title={url}
                aria-label={t('jsonViewer.openUrl', {url, defaultValue: 'Open {{url}}'})}
                className="inline-flex items-center p-0.5 text-muted hover:text-primary transition-colors rounded focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus cursor-pointer"
            >
                <ExternalLink size={12} className="shrink-0" />
            </button>
        </span>
    );
};

const ColorSwatchNode: React.FC<CustomNodeProps> = ({value, originalNode}) => {
    const color = typeof value === 'string' ? value.trim() : '';

    return (
        <span className="inline-flex items-center gap-1.5">
            <span
                aria-hidden="true"
                className="inline-block w-3 h-3 rounded-sm border border-strong shrink-0"
                style={{backgroundColor: color}}
            />
            {originalNode}
        </span>
    );
};

const CUSTOM_NODE_DEFINITIONS: CustomNodeDefinition[] = [
    {
        condition: ({value}) => isLinkString(value),
        element: LinkNode,
        passOriginalNode: true,
        showOnView: true,
        showOnEdit: false,
    },
    {
        condition: ({value}) => isColorString(value),
        element: ColorSwatchNode,
        passOriginalNode: true,
        showOnView: true,
        showOnEdit: false,
    },
];

const CONTROL_BUTTON_BASE_CLASS =
    'inline-flex items-center gap-1 px-2 py-1.5 text-xs border rounded transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus';
const CONTROL_BUTTON_CLASS = `${CONTROL_BUTTON_BASE_CLASS} text-muted hover:text-primary bg-base border-strong`;
const CONTROL_BUTTON_PRESSED_CLASS = `${CONTROL_BUTTON_BASE_CLASS} bg-accent-primary/30 text-accent border-accent-primary/50`;

interface TreeControlsProps {
    disabled: boolean;
    onExpandAll: () => void;
    onCollapseAll: () => void;
    /** Shown only for read-only trees: an editable tree keeps the document's own key order. */
    sortKeys?: {pressed: boolean; onToggle: () => void};
    /** Shown only for read-only trees: opens collections down to the chosen level. */
    onExpandToLevel?: (level: number) => void;
}

const TreeControls = ({
    disabled,
    onExpandAll,
    onCollapseAll,
    sortKeys,
    onExpandToLevel,
}: TreeControlsProps) => {
    const {t} = useTranslation();
    const levelLabelId = useId();
    return (
        <div className="flex items-center gap-1 flex-shrink-0">
            <button
                type="button"
                onClick={onExpandAll}
                disabled={disabled}
                className={CONTROL_BUTTON_CLASS}
            >
                <ChevronsUpDown size={14} aria-hidden="true" />
                {t('jsonInput.expandAll')}
            </button>
            <button
                type="button"
                onClick={onCollapseAll}
                disabled={disabled}
                className={CONTROL_BUTTON_CLASS}
            >
                <ChevronsDownUp size={14} aria-hidden="true" />
                {t('jsonInput.collapseAll')}
            </button>
            {sortKeys && (
                <button
                    type="button"
                    onClick={sortKeys.onToggle}
                    disabled={disabled}
                    aria-pressed={sortKeys.pressed}
                    className={
                        sortKeys.pressed ? CONTROL_BUTTON_PRESSED_CLASS : CONTROL_BUTTON_CLASS
                    }
                >
                    <ArrowDownAZ size={14} aria-hidden="true" />
                    {t('jsonInput.sortKeys')}
                </button>
            )}
            {onExpandToLevel && (
                <div
                    role="group"
                    aria-labelledby={levelLabelId}
                    className="flex items-center gap-1"
                >
                    <span id={levelLabelId} className="text-xs text-muted ps-1">
                        {t('jsonInput.expandToLevel')}
                    </span>
                    {JSON_TREE_EXPAND_LEVELS.map((level) => (
                        <button
                            key={level}
                            type="button"
                            onClick={() => onExpandToLevel(level)}
                            disabled={disabled}
                            aria-label={t('jsonInput.expandToLevelN', {level})}
                            title={t('jsonInput.expandToLevelN', {level})}
                            className={CONTROL_BUTTON_CLASS}
                        >
                            {level}
                        </button>
                    ))}
                </div>
            )}
        </div>
    );
};

export const JsonTreeView = ({
    value,
    onChange,
    readOnly,
    searchQuery,
    onCopy,
    fillHeight = false,
}: JsonTreeViewProps) => {
    const {t} = useTranslation();
    const themeContext = useContext(ThemeContext);
    const currentTheme = themeContext?.currentTheme;
    const [internalSearch, setInternalSearch] = useState('');
    const [externalTriggers, setExternalTriggers] = useState<ExternalTriggers | undefined>(
        undefined,
    );
    const [sortKeys, setSortKeys] = useState(false);

    const isViewOnly = readOnly === true || onChange === undefined;
    const keySort = isViewOnly && sortKeys ? compareJsonKeys : false;
    const externalSearchProvided = searchQuery !== undefined;
    const effectiveSearch = externalSearchProvided ? searchQuery : internalSearch;

    const editorTheme = useMemo(() => buildTheme(currentTheme), [currentTheme]);

    const handleSetData = isViewOnly ? undefined : (next: JsonData) => onChange!(next);

    const enableClipboard = onCopy
        ? (input: {stringValue: string; success: boolean}) => {
              if (input.success) onCopy(input.stringValue);
          }
        : true;

    const controls = (
        <TreeControls
            disabled={!hasCollapsibleNodes(value)}
            onExpandAll={() => setExternalTriggers(buildCollapseTrigger(false))}
            onCollapseAll={() => setExternalTriggers(buildCollapseTrigger(true))}
            sortKeys={
                isViewOnly
                    ? {pressed: sortKeys, onToggle: () => setSortKeys((on) => !on)}
                    : undefined
            }
            onExpandToLevel={
                isViewOnly
                    ? (level) => setExternalTriggers(buildExpandToLevelTrigger(value, level))
                    : undefined
            }
        />
    );

    if (fillHeight) {
        return (
            <div className="flex flex-col gap-2 h-full min-h-0">
                <div className="flex items-center gap-2 flex-shrink-0">
                    {!externalSearchProvided && (
                        <div className="flex flex-1 items-center gap-2 bg-base border border-strong rounded px-2 py-1.5 focus-within:border-focus transition-colors">
                            <Search size={14} className="text-muted shrink-0" />
                            <input
                                autoCorrect="off"
                                autoCapitalize="off"
                                autoComplete="off"
                                type="text"
                                role="searchbox"
                                value={internalSearch}
                                onChange={(e) => setInternalSearch(e.target.value)}
                                placeholder={t('jsonInput.search')}
                                spellCheck={false}
                                className="w-full bg-transparent border-none text-sm text-primary focus:outline-none placeholder:text-muted"
                            />
                        </div>
                    )}
                    {controls}
                </div>
                <div
                    dir="ltr"
                    className="flex-1 min-h-0 overflow-auto bg-base border border-strong rounded px-3 py-2"
                >
                    <JsonEditor
                        data={value as JsonData}
                        setData={handleSetData}
                        restrictEdit={
                            isViewOnly ? true : ({value: v}) => typeof v === 'object' && v !== null
                        }
                        restrictAdd={true}
                        restrictDelete={true}
                        restrictTypeSelection={true}
                        searchText={effectiveSearch}
                        searchFilter="all"
                        theme={{
                            ...editorTheme,
                            styles: {
                                ...editorTheme.styles,
                                container: {
                                    ...((editorTheme.styles?.container ?? {}) as Record<
                                        string,
                                        unknown
                                    >),
                                    border: 'none',
                                    borderRadius: 0,
                                    backgroundColor: 'transparent',
                                },
                            },
                        }}
                        customNodeDefinitions={CUSTOM_NODE_DEFINITIONS}
                        enableClipboard={enableClipboard}
                        externalTriggers={externalTriggers}
                        keySort={keySort}
                    />
                </div>
            </div>
        );
    }

    return (
        <div className="space-y-2">
            <div className="flex items-center gap-2">
                {!externalSearchProvided && (
                    <div className="flex flex-1 items-center gap-2 bg-base border border-strong rounded px-2 py-1.5 focus-within:border-focus transition-colors">
                        <Search size={14} className="text-muted shrink-0" />
                        <input
                            autoCorrect="off"
                            autoCapitalize="off"
                            autoComplete="off"
                            type="text"
                            role="searchbox"
                            value={internalSearch}
                            onChange={(e) => setInternalSearch(e.target.value)}
                            placeholder={t('jsonInput.search')}
                            spellCheck={false}
                            className="w-full bg-transparent border-none text-sm text-primary focus:outline-none placeholder:text-muted"
                        />
                    </div>
                )}
                {controls}
            </div>
            <div
                dir="ltr"
                className="max-h-[280px] overflow-auto bg-base border border-strong rounded [overflow-wrap:anywhere] [&_*]:!max-w-full"
            >
                <JsonEditor
                    data={value as JsonData}
                    setData={handleSetData}
                    restrictEdit={isViewOnly}
                    restrictAdd={true}
                    restrictDelete={true}
                    restrictTypeSelection={true}
                    searchText={effectiveSearch}
                    searchFilter="all"
                    theme={{
                        ...editorTheme,
                        styles: {
                            ...editorTheme.styles,
                            container: {
                                ...((editorTheme.styles?.container ?? {}) as Record<
                                    string,
                                    unknown
                                >),
                                border: 'none',
                                borderRadius: 0,
                                backgroundColor: 'transparent',
                            },
                        },
                    }}
                    customNodeDefinitions={CUSTOM_NODE_DEFINITIONS}
                    enableClipboard={enableClipboard}
                    externalTriggers={externalTriggers}
                    keySort={keySort}
                />
            </div>
        </div>
    );
};
