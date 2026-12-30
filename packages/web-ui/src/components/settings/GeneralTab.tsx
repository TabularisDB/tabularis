import {useTranslation} from 'react-i18next';
import {useOverlayTitleBar} from '@/hooks/useOverlayTitleBar';
import {useSettings} from '@/hooks/useSettings';
import {
    DEFAULT_SETTINGS,
    type CopyFormat,
    type CopyNullLabel,
    type ERDiagramLayout,
    type ManualCommitCloseAction,
    type TitleBarItem,
    type WindowDecorationsMode,
} from '@/contexts/SettingsContext';
import {
    SettingSection,
    SettingRow,
    SettingToggle,
    SettingButtonGroup,
    SettingNumberInput,
} from './SettingControls';
import {DEFAULT_NOTIFY_THRESHOLD_SEC} from '@/utils/queryNotification';
import {DEFAULT_NULL_DISPLAY, type NullDisplay} from '@/utils/nullDisplay';

export function GeneralTab() {
    const {t} = useTranslation();
    const {settings, updateSetting, updateSettings} = useSettings();
    const overlayTitleBar = useOverlayTitleBar();

    const handleWindowDecorationsChange = (value: WindowDecorationsMode | 'merged') => {
        if (!overlayTitleBar.supported) {
            if (value !== 'merged') updateSetting('windowDecorations', value);
            return;
        }
        // Stored apart from the mode: older versions reject a config with an unknown mode.
        const merged = value === 'merged';
        updateSettings({
            windowDecorations: merged ? 'automatic' : value,
            overlayTitleBar: merged,
        }).catch((err) => console.error('Failed to save window decorations:', err));
    };

    return (
        <div>
            <SettingSection title={t('settings.startup')}>
                <SettingRow
                    label={t('settings.showWelcome')}
                    description={t('settings.showWelcomeDesc')}
                >
                    <SettingToggle
                        checked={settings.showWelcome !== false}
                        onChange={(v) => updateSetting('showWelcome', v)}
                    />
                </SettingRow>

                <SettingRow
                    label={t('settings.autoConnectLastConnection')}
                    description={t('settings.autoConnectLastConnectionDesc')}
                >
                    <SettingToggle
                        checked={settings.autoConnectLastConnection !== false}
                        onChange={(v) => updateSetting('autoConnectLastConnection', v)}
                    />
                </SettingRow>

                <SettingRow
                    label={t('settings.startMaximized')}
                    description={t('settings.startMaximizedDesc')}
                >
                    <SettingToggle
                        checked={settings.startMaximized === true}
                        onChange={(v) => updateSetting('startMaximized', v)}
                    />
                </SettingRow>

                <SettingRow
                    label={t('settings.windowDecorations')}
                    description={
                        overlayTitleBar.supported
                            ? `${t('settings.windowDecorationsDesc')} ${t('settings.windowDecorationsMerged')}: ${t('settings.windowDecorationsMergedDesc')}`
                            : t('settings.windowDecorationsDesc')
                    }
                >
                    <SettingButtonGroup<WindowDecorationsMode | 'merged'>
                        value={
                            overlayTitleBar.enabled
                                ? 'merged'
                                : (settings.windowDecorations ??
                                  DEFAULT_SETTINGS.windowDecorations ??
                                  'automatic')
                        }
                        onChange={handleWindowDecorationsChange}
                        options={[
                            {
                                value: 'automatic',
                                label: t('settings.windowDecorationsAutomatic'),
                            },
                            {
                                value: 'alwaysShow',
                                label: t('settings.windowDecorationsAlwaysShow'),
                            },
                            {
                                value: 'alwaysHide',
                                label: t('settings.windowDecorationsAlwaysHide'),
                            },
                            ...(overlayTitleBar.supported
                                ? [
                                      {
                                          value: 'merged' as const,
                                          label: t('settings.windowDecorationsMerged'),
                                      },
                                  ]
                                : []),
                        ]}
                    />
                </SettingRow>

                {overlayTitleBar.enabled && (
                    <SettingRow
                        label={t('settings.titleBarItems')}
                        description={t('settings.titleBarItemsDesc')}
                    >
                        <SettingButtonGroup<TitleBarItem>
                            value={overlayTitleBar.items}
                            onChange={(item) =>
                                updateSetting(
                                    'titleBarItems',
                                    overlayTitleBar.items.includes(item)
                                        ? overlayTitleBar.items.filter((other) => other !== item)
                                        : [...overlayTitleBar.items, item],
                                )
                            }
                            options={[
                                {value: 'logo', label: t('settings.titleBarItemsLogo')},
                                {value: 'connection', label: t('settings.titleBarItemsConnection')},
                                {value: 'database', label: t('settings.titleBarItemsDatabase')},
                                {value: 'schema', label: t('settings.titleBarItemsSchema')},
                                {value: 'table', label: t('settings.titleBarItemsTable')},
                            ]}
                        />
                    </SettingRow>
                )}
            </SettingSection>

            <SettingSection title={t('settings.sidebarSection')}>
                <SettingRow
                    label={t('settings.groupSidebarConnectionsByFolder')}
                    description={t('settings.groupSidebarConnectionsByFolderDesc')}
                >
                    <SettingToggle
                        checked={settings.groupSidebarConnectionsByFolder === true}
                        onChange={(v) => updateSetting('groupSidebarConnectionsByFolder', v)}
                    />
                </SettingRow>
                <SettingRow
                    label={t('settings.christmasMode')}
                    description={t('settings.christmasModeDesc')}
                >
                    <SettingToggle
                        checked={settings.christmasMode !== false}
                        onChange={(v) => updateSetting('christmasMode', v)}
                    />
                </SettingRow>
            </SettingSection>

            <SettingSection title={t('settings.dataEditor')}>
                <SettingRow label={t('settings.pageSize')} description={t('settings.pageSizeDesc')}>
                    <SettingNumberInput
                        value={settings.resultPageSize ?? DEFAULT_SETTINGS.resultPageSize}
                        onChange={(v) =>
                            updateSetting('resultPageSize', v || DEFAULT_SETTINGS.resultPageSize)
                        }
                        min={0}
                        suffix={t('settings.rows')}
                        fallback={DEFAULT_SETTINGS.resultPageSize}
                    />
                </SettingRow>

                <SettingRow
                    label={t('settings.copyFormat')}
                    description={t('settings.copyFormatDesc')}
                >
                    <SettingButtonGroup<CopyFormat>
                        value={(settings.copyFormat ?? DEFAULT_SETTINGS.copyFormat) as CopyFormat}
                        onChange={(v) => updateSetting('copyFormat', v)}
                        options={[
                            {value: 'csv', label: 'CSV'},
                            {value: 'json', label: 'JSON'},
                            {value: 'sql-insert', label: 'SQL INSERT'},
                            {value: 'sql-update', label: 'SQL UPDATE'},
                            {value: 'markdown', label: 'Markdown'},
                        ]}
                    />
                </SettingRow>

                <SettingRow
                    label={t('settings.nullDisplay')}
                    description={t('settings.nullDisplayDesc')}
                >
                    <SettingButtonGroup<NullDisplay>
                        value={settings.nullDisplay ?? DEFAULT_NULL_DISPLAY}
                        onChange={(v) => updateSetting('nullDisplay', v)}
                        options={[
                            {value: 'default', label: t('dataGrid.null')},
                            {value: 'parenthesized', label: '(null)'},
                            {value: 'emptySet', label: '∅'},
                            {value: 'empty', label: t('settings.nullDisplayEmpty')},
                        ]}
                    />
                </SettingRow>

                <SettingRow
                    label={t('settings.csvDelimiter')}
                    description={t('settings.csvDelimiterDesc')}
                >
                    <SettingButtonGroup
                        value={settings.csvDelimiter ?? ','}
                        onChange={(v) => updateSetting('csvDelimiter', v)}
                        options={[
                            {value: ',', label: t('settings.delimiterComma')},
                            {value: ';', label: t('settings.delimiterSemicolon')},
                            {value: '\t', label: t('settings.delimiterTab')},
                            {value: '|', label: t('settings.delimiterPipe')},
                        ]}
                    />
                </SettingRow>

                <SettingRow
                    label={t('settings.csvIncludeHeaders')}
                    description={t('settings.csvIncludeHeadersDesc')}
                >
                    <SettingToggle
                        checked={
                            settings.csvIncludeHeaders ?? DEFAULT_SETTINGS.csvIncludeHeaders ?? true
                        }
                        onChange={(v) => updateSetting('csvIncludeHeaders', v)}
                    />
                </SettingRow>

                <SettingRow
                    label={t('settings.copyNullLabel')}
                    description={t('settings.copyNullLabelDesc')}
                >
                    <SettingButtonGroup<CopyNullLabel>
                        value={settings.copyNullLabel ?? DEFAULT_SETTINGS.copyNullLabel ?? 'null'}
                        onChange={(v) => updateSetting('copyNullLabel', v)}
                        options={[
                            {value: 'null', label: 'null'},
                            {value: 'NULL', label: 'NULL'},
                            {value: '', label: t('settings.copyNullLabelEmpty')},
                        ]}
                    />
                </SettingRow>

                <SettingRow
                    label={t('settings.rowEditorFollowSelection')}
                    description={t('settings.rowEditorFollowSelectionDesc')}
                >
                    <SettingToggle
                        checked={settings.rowEditorFollowSelection ?? true}
                        onChange={(v) => updateSetting('rowEditorFollowSelection', v)}
                    />
                </SettingRow>

                <SettingRow
                    label={t('settings.cellDoubleClickAction')}
                    description={t('settings.cellDoubleClickActionDesc')}
                >
                    <SettingButtonGroup
                        value={settings.cellDoubleClickAction ?? 'inline'}
                        onChange={(v) => updateSetting('cellDoubleClickAction', v)}
                        options={[
                            {value: 'inline', label: t('settings.cellDoubleClickInline')},
                            {value: 'sidebar', label: t('settings.cellDoubleClickSidebar')},
                            {value: 'both', label: t('settings.cellDoubleClickBoth')},
                        ]}
                    />
                </SettingRow>
            </SettingSection>

            <SettingSection title={t('settings.queryExecution')}>
                <SettingRow
                    label={t('settings.runStatementUnderCursor')}
                    description={t('settings.runStatementUnderCursorDesc')}
                >
                    <SettingToggle
                        checked={settings.runStatementUnderCursor !== false}
                        onChange={(v) => updateSetting('runStatementUnderCursor', v)}
                    />
                </SettingRow>

                <SettingRow
                    label={t('settings.editorStatementRunButtons')}
                    description={t('settings.editorStatementRunButtonsDesc')}
                >
                    <SettingToggle
                        checked={settings.editorStatementRunButtons !== false}
                        onChange={(v) => updateSetting('editorStatementRunButtons', v)}
                    />
                </SettingRow>

                <SettingRow
                    label={t('settings.safetyConfirmationDelay')}
                    description={t('settings.safetyConfirmationDelayDesc')}
                >
                    <SettingToggle
                        checked={settings.safetyConfirmationDelayEnabled === true}
                        onChange={(v) => updateSetting('safetyConfirmationDelayEnabled', v)}
                    />
                </SettingRow>

                <SettingRow
                    label={t('settings.manualCommitCloseAction')}
                    description={t('settings.manualCommitCloseActionDesc')}
                >
                    <SettingButtonGroup<ManualCommitCloseAction>
                        value={settings.manualCommitCloseAction ?? 'ask'}
                        onChange={(value) => updateSetting('manualCommitCloseAction', value)}
                        options={[
                            {value: 'ask', label: t('settings.manualCommitCloseAsk')},
                            {value: 'commit', label: t('editor.transaction.commit')},
                            {value: 'rollback', label: t('editor.transaction.rollback')},
                        ]}
                    />
                </SettingRow>

                <SettingRow
                    label={t('settings.notifyLongQueries')}
                    description={t('settings.notifyLongQueriesDesc')}
                >
                    <SettingToggle
                        checked={settings.notifyLongQueries !== false}
                        onChange={(v) => updateSetting('notifyLongQueries', v)}
                    />
                </SettingRow>

                <SettingRow
                    label={t('settings.notifyLongQueriesThreshold')}
                    description={t('settings.notifyLongQueriesThresholdDesc')}
                >
                    <SettingNumberInput
                        value={
                            settings.notifyLongQueriesThresholdSec ?? DEFAULT_NOTIFY_THRESHOLD_SEC
                        }
                        onChange={(v) =>
                            updateSetting(
                                'notifyLongQueriesThresholdSec',
                                v ?? DEFAULT_NOTIFY_THRESHOLD_SEC,
                            )
                        }
                        min={1}
                        max={3600}
                        suffix={t('settings.seconds')}
                        fallback={DEFAULT_NOTIFY_THRESHOLD_SEC}
                    />
                </SettingRow>
            </SettingSection>

            <SettingSection title={t('settings.connectionHealthCheck')}>
                <SettingRow
                    label={t('settings.pingInterval')}
                    description={t('settings.pingIntervalDesc')}
                >
                    <SettingNumberInput
                        value={settings.pingInterval ?? DEFAULT_SETTINGS.pingInterval ?? 30}
                        onChange={(v) =>
                            updateSetting('pingInterval', v ?? DEFAULT_SETTINGS.pingInterval ?? 30)
                        }
                        min={0}
                        max={120}
                        suffix={t('settings.seconds')}
                        fallback={DEFAULT_SETTINGS.pingInterval ?? 30}
                    />
                </SettingRow>

                <SettingRow
                    label={t('settings.autoReconnect')}
                    description={t('settings.autoReconnectDesc')}
                >
                    <SettingToggle
                        checked={settings.autoReconnect === true}
                        onChange={(v) => updateSetting('autoReconnect', v)}
                    />
                </SettingRow>
            </SettingSection>

            <SettingSection title={t('settings.queryHistory')}>
                <SettingRow
                    label={t('settings.queryHistoryMaxEntries')}
                    description={t('settings.queryHistoryMaxEntriesDesc')}
                >
                    <SettingNumberInput
                        value={
                            settings.queryHistoryMaxEntries ??
                            DEFAULT_SETTINGS.queryHistoryMaxEntries ??
                            500
                        }
                        onChange={(v) =>
                            updateSetting(
                                'queryHistoryMaxEntries',
                                v ?? DEFAULT_SETTINGS.queryHistoryMaxEntries ?? 500,
                            )
                        }
                        min={50}
                        max={5000}
                        suffix={t('settings.entries')}
                        fallback={DEFAULT_SETTINGS.queryHistoryMaxEntries ?? 500}
                    />
                </SettingRow>
            </SettingSection>

            <SettingSection title={t('settings.erDiagram')}>
                <SettingRow
                    label={t('settings.erDiagramDefaultLayout')}
                    description={t('settings.erDiagramDefaultLayoutDesc')}
                >
                    <SettingButtonGroup<ERDiagramLayout>
                        value={
                            (settings.erDiagramDefaultLayout ??
                                DEFAULT_SETTINGS.erDiagramDefaultLayout) as ERDiagramLayout
                        }
                        onChange={(v) => updateSetting('erDiagramDefaultLayout', v)}
                        options={[
                            {value: 'LR', label: t('erDiagram.horizontal')},
                            {value: 'TB', label: t('erDiagram.vertical')},
                        ]}
                    />
                </SettingRow>
            </SettingSection>
        </div>
    );
}
