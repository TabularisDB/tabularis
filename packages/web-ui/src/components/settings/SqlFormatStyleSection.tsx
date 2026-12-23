import {useMemo, useRef, useState} from 'react';
import {useTranslation} from 'react-i18next';
import {Download, Upload} from 'lucide-react';
import clsx from 'clsx';
import {Select} from '@/components/ui/Select';
import {usePlatformCapabilities} from '@/hooks/usePlatformCapabilities';
import {useSettings} from '@/hooks/useSettings';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import type {Settings} from '@/contexts/SettingsContext';
import {downloadTextFile} from '@/utils/fileDownloads';
import {
    DEFAULT_SQL_FORMAT_PRESET,
    exportSqlFormatStyleJson,
    formatSqlWithStyle,
    importSqlFormatStyleJson,
    isSqlFormatPresetId,
    resolveSqlFormatPreset,
    SQL_FORMAT_PRESET_IDS,
    SQL_FORMAT_PREVIEW_SAMPLE,
    type SqlFormatPresetId,
    type SqlFormatStyleImportError,
} from '@/utils/sqlFormatStyles';
import {
    SettingButtonGroup,
    SettingNumberInput,
    SettingRow,
    SettingSection,
    SettingToggle,
} from './SettingControls';

function translateImportError(
    t: (key: string, options?: Record<string, unknown>) => string,
    error: SqlFormatStyleImportError,
): string {
    switch (error.code) {
        case 'invalidJson':
            return t('settings.formatter_styleImportErr_invalidJson');
        case 'notAnObject':
            return t('settings.formatter_styleImportErr_notAnObject');
        case 'unsupportedSchemaVersion':
            return t('settings.formatter_styleImportErr_unsupportedSchemaVersion', {
                value: error.value ?? '',
            });
        case 'unknownPreset':
            return t('settings.formatter_styleImportErr_unknownPreset', {
                value: error.value ?? '',
            });
        case 'invalidOptions':
            return t('settings.formatter_styleImportErr_invalidOptions');
        case 'invalidPostActions':
            return t('settings.formatter_styleImportErr_invalidPostActions');
        case 'invalidField':
            return t('settings.formatter_styleImportErr_invalidField', {
                field: error.field ?? '',
            });
    }
}

export function SqlFormatStyleSection() {
    const {t} = useTranslation();
    const {settings, updateSetting, updateSettings} = useSettings();
    const client = useTabularisClient();
    const platform = usePlatformCapabilities();
    const [isImportingStyle, setIsImportingStyle] = useState(false);
    const prefsRevisionRef = useRef(0);
    const [formatStyleMessage, setFormatStyleMessage] = useState<{
        kind: 'success' | 'error';
        text: string;
    } | null>(null);

    const activePreset: SqlFormatPresetId = isSqlFormatPresetId(settings.formatterPreset)
        ? settings.formatterPreset
        : DEFAULT_SQL_FORMAT_PRESET;

    const insertSemicolons = settings.formatterInsertSemicolons === true;
    const qualifyIdentifiers = settings.formatterQualifyIdentifiers === true;
    const expandStar = settings.formatterExpandStar === true;

    const formatPreview = useMemo(
        () =>
            formatSqlWithStyle(SQL_FORMAT_PREVIEW_SAMPLE, 'postgres', {
                preset: activePreset,
                overrides: {
                    keywordCase: settings.formatterKeywordCase ?? undefined,
                    functionCase: settings.formatterFunctionCase ?? undefined,
                    indentStyle: settings.formatterIndentStyle ?? undefined,
                    tabWidth: settings.formatterTabWidth ?? undefined,
                    useTabs: settings.formatterUseTabs ?? undefined,
                    linesBetweenQueries: settings.formatterLinesBetweenQueries ?? undefined,
                    denseOperators: settings.formatterDenseOperators ?? undefined,
                },
                postActions: {
                    insertSemicolons,
                    qualifyIdentifiers,
                    expandStar,
                },
            }),
        [
            activePreset,
            expandStar,
            insertSemicolons,
            qualifyIdentifiers,
            settings.formatterDenseOperators,
            settings.formatterFunctionCase,
            settings.formatterIndentStyle,
            settings.formatterKeywordCase,
            settings.formatterLinesBetweenQueries,
            settings.formatterTabWidth,
            settings.formatterUseTabs,
        ],
    );

    const persistPatch = async (patch: Partial<Settings>) => {
        if (updateSettings) {
            await updateSettings(patch);
            return;
        }
        // Fallback for unit-test mocks that only provide `updateSetting`:
        // verify backend persistence atomically first, then sync React state.
        await client.call('save_config', {config: patch});
        const entries = Object.entries(patch) as Array<[keyof Settings, Settings[keyof Settings]]>;
        await Promise.all(entries.map(([key, value]) => updateSetting(key, value as never)));
    };

    const handleSelectFormatPreset = (value: string) => {
        if (isImportingStyle || !isSqlFormatPresetId(value)) return;
        prefsRevisionRef.current += 1;
        const nextPreset: SqlFormatPresetId = value;
        const presetOptions = resolveSqlFormatPreset(nextPreset);
        setFormatStyleMessage(null);
        const patch: Partial<Settings> = {
            formatterPreset: nextPreset,
            formatterKeywordCase: presetOptions.keywordCase,
            formatterFunctionCase: presetOptions.functionCase,
            formatterIndentStyle: presetOptions.indentStyle,
            formatterTabWidth: presetOptions.tabWidth,
            formatterUseTabs: presetOptions.useTabs,
            formatterLinesBetweenQueries: presetOptions.linesBetweenQueries,
            formatterDenseOperators: presetOptions.denseOperators,
        };
        if (updateSettings) {
            void updateSettings(patch).catch((error: unknown) => {
                setFormatStyleMessage({
                    kind: 'error',
                    text: t('settings.formatter_styleImportError', {
                        error: error instanceof Error ? error.message : String(error),
                    }),
                });
            });
            return;
        }
        void updateSetting('formatterPreset', nextPreset);
        void updateSetting('formatterKeywordCase', presetOptions.keywordCase);
        void updateSetting('formatterFunctionCase', presetOptions.functionCase);
        void updateSetting('formatterIndentStyle', presetOptions.indentStyle);
        void updateSetting('formatterTabWidth', presetOptions.tabWidth);
        void updateSetting('formatterUseTabs', presetOptions.useTabs);
        void updateSetting('formatterLinesBetweenQueries', presetOptions.linesBetweenQueries);
        void updateSetting('formatterDenseOperators', presetOptions.denseOperators);
    };

    const handleTogglePostAction = (
        key: 'formatterInsertSemicolons' | 'formatterQualifyIdentifiers' | 'formatterExpandStar',
        checked: boolean,
    ) => {
        if (isImportingStyle) return;
        prefsRevisionRef.current += 1;
        setFormatStyleMessage(null);
        void updateSetting(key, checked);
    };

    const handleExportFormatStyle = async () => {
        try {
            const json = exportSqlFormatStyleJson({
                preset: activePreset,
                options: {
                    keywordCase: settings.formatterKeywordCase ?? undefined,
                    functionCase: settings.formatterFunctionCase ?? undefined,
                    indentStyle: settings.formatterIndentStyle ?? undefined,
                    tabWidth: settings.formatterTabWidth ?? undefined,
                    useTabs: settings.formatterUseTabs ?? undefined,
                    linesBetweenQueries: settings.formatterLinesBetweenQueries ?? undefined,
                    denseOperators: settings.formatterDenseOperators ?? undefined,
                },
                postActions: {
                    insertSemicolons,
                    qualifyIdentifiers,
                    expandStar,
                },
            });
            await downloadTextFile(platform, {
                fileName: 'tabularis-sql-format-style.json',
                contents: json,
                mimeType: 'application/json',
                filters: [{name: 'JSON', extensions: ['json']}],
            });
        } catch (error) {
            setFormatStyleMessage({
                kind: 'error',
                text: t('settings.formatter_styleExportError', {
                    error: error instanceof Error ? error.message : String(error),
                }),
            });
        }
    };

    const handleImportFormatStyle = async () => {
        if (isImportingStyle) return;
        const startRevision = (prefsRevisionRef.current += 1);
        setIsImportingStyle(true);
        try {
            const selected = await platform.chooseInputFile({
                filters: [{name: 'JSON', extensions: ['json']}],
            });
            if (!selected) {
                return;
            }
            const rawBytes = await platform.readInputFile(selected.reference);
            const text = new TextDecoder().decode(rawBytes);
            const result = importSqlFormatStyleJson(text);
            if (!result.ok) {
                setFormatStyleMessage({
                    kind: 'error',
                    text: t('settings.formatter_styleImportError', {
                        error: translateImportError(t, result.error),
                    }),
                });
                return;
            }
            if (prefsRevisionRef.current !== startRevision) {
                return;
            }
            const patch: Partial<Settings> = {
                formatterPreset: result.style.preset,
                formatterKeywordCase: result.style.options.keywordCase,
                formatterFunctionCase: result.style.options.functionCase,
                formatterIndentStyle: result.style.options.indentStyle,
                formatterTabWidth: result.style.options.tabWidth,
                formatterUseTabs: result.style.options.useTabs,
                formatterLinesBetweenQueries: result.style.options.linesBetweenQueries,
                formatterDenseOperators: result.style.options.denseOperators,
                formatterInsertSemicolons: result.style.postActions.insertSemicolons,
                formatterQualifyIdentifiers: result.style.postActions.qualifyIdentifiers,
                formatterExpandStar: result.style.postActions.expandStar,
            };
            await persistPatch(patch);
            if (prefsRevisionRef.current !== startRevision) {
                return;
            }
            setFormatStyleMessage({
                kind: 'success',
                text: t('settings.formatter_styleImported'),
            });
        } catch (error) {
            setFormatStyleMessage({
                kind: 'error',
                text: t('settings.formatter_styleImportError', {
                    error: error instanceof Error ? error.message : String(error),
                }),
            });
        } finally {
            setIsImportingStyle(false);
        }
    };

    return (
        <SettingSection title={t('settings.formatter_title')}>
            <SettingRow
                label={t('settings.formatter_preset')}
                description={t('settings.formatter_presetDesc')}
            >
                <Select
                    ariaLabel={t('settings.formatter_preset')}
                    variant="form"
                    className="min-w-48"
                    value={activePreset}
                    options={[...SQL_FORMAT_PRESET_IDS]}
                    labels={{
                        'tabularis-default': t('settings.formatter_presetDefault'),
                        compact: t('settings.formatter_presetCompact'),
                        verbose: t('settings.formatter_presetVerbose'),
                    }}
                    onChange={handleSelectFormatPreset}
                />
            </SettingRow>

            <SettingRow
                label={t('settings.formatter_keywordCase')}
                description={t('settings.formatter_keywordCaseDesc')}
            >
                <SettingButtonGroup
                    value={settings.formatterKeywordCase ?? 'upper'}
                    onChange={(v) => updateSetting('formatterKeywordCase', v)}
                    options={[
                        {value: 'upper', label: 'UPPER'},
                        {value: 'lower', label: 'lower'},
                        {value: 'preserve', label: 'Preserve'},
                    ]}
                    mono
                />
            </SettingRow>

            <SettingRow
                label={t('settings.formatter_functionCase')}
                description={t('settings.formatter_functionCaseDesc')}
            >
                <SettingButtonGroup
                    value={settings.formatterFunctionCase ?? 'preserve'}
                    onChange={(v) => updateSetting('formatterFunctionCase', v)}
                    options={[
                        {value: 'upper', label: 'UPPER'},
                        {value: 'lower', label: 'lower'},
                        {value: 'preserve', label: 'Preserve'},
                    ]}
                    mono
                />
            </SettingRow>

            <SettingRow
                label={t('settings.formatter_indentStyle')}
                description={t('settings.formatter_indentStyleDesc')}
            >
                <SettingButtonGroup
                    value={settings.formatterIndentStyle ?? 'standard'}
                    onChange={(v) => updateSetting('formatterIndentStyle', v)}
                    options={[
                        {value: 'standard', label: 'Standard'},
                        {value: 'tabularLeft', label: 'Tabular Left'},
                        {value: 'tabularRight', label: 'Tabular Right'},
                    ]}
                />
            </SettingRow>

            <SettingRow label={t('settings.formatter_tabWidth')}>
                <SettingButtonGroup
                    value={settings.formatterTabWidth ?? 2}
                    onChange={(v) => updateSetting('formatterTabWidth', v)}
                    options={[
                        {value: 2, label: '2'},
                        {value: 4, label: '4'},
                    ]}
                    mono
                />
            </SettingRow>

            <SettingRow
                label={t('settings.formatter_useTabs')}
                description={t('settings.formatter_useTabsDesc')}
            >
                <SettingToggle
                    checked={settings.formatterUseTabs ?? false}
                    onChange={(v) => updateSetting('formatterUseTabs', v)}
                />
            </SettingRow>

            <SettingRow
                label={t('settings.formatter_linesBetweenQueries')}
                description={t('settings.formatter_linesBetweenQueriesDesc')}
            >
                <SettingNumberInput
                    value={settings.formatterLinesBetweenQueries ?? 1}
                    onChange={(v) => updateSetting('formatterLinesBetweenQueries', v)}
                    min={0}
                    max={5}
                    step={1}
                />
            </SettingRow>

            <SettingRow
                label={t('settings.formatter_denseOperators')}
                description={t('settings.formatter_denseOperatorsDesc')}
            >
                <SettingToggle
                    checked={settings.formatterDenseOperators ?? false}
                    onChange={(v) => updateSetting('formatterDenseOperators', v)}
                />
            </SettingRow>

            <div className="pt-3 mt-2 border-t border-default">
                <p className="text-sm text-primary">{t('settings.formatter_postActions')}</p>
                <p className="text-xs text-muted mt-0.5 mb-2">
                    {t('settings.formatter_postActionsDesc')}
                </p>
                <SettingRow
                    label={t('settings.formatter_insertSemicolons')}
                    description={t('settings.formatter_insertSemicolonsDesc')}
                >
                    <SettingToggle
                        checked={insertSemicolons}
                        onChange={(v) => handleTogglePostAction('formatterInsertSemicolons', v)}
                    />
                </SettingRow>
                <SettingRow
                    label={t('settings.formatter_qualifyIdentifiers')}
                    description={t('settings.formatter_qualifyIdentifiersDesc')}
                >
                    <SettingToggle
                        checked={qualifyIdentifiers}
                        onChange={(v) => handleTogglePostAction('formatterQualifyIdentifiers', v)}
                    />
                </SettingRow>
                <SettingRow
                    label={t('settings.formatter_expandStar')}
                    description={t('settings.formatter_expandStarDesc')}
                >
                    <SettingToggle
                        checked={expandStar}
                        onChange={(v) => handleTogglePostAction('formatterExpandStar', v)}
                    />
                </SettingRow>
            </div>

            <div className="bg-base border border-default rounded-lg p-4 mt-3">
                <p className="text-xs text-muted mb-2">{t('settings.formatter_preview')}:</p>
                <pre
                    data-testid="sql-format-preview"
                    className="text-xs font-mono text-primary overflow-x-auto whitespace-pre"
                >
                    {formatPreview}
                </pre>
            </div>

            <SettingRow
                label={t('settings.formatter_styleShare')}
                description={t('settings.formatter_styleShareDesc')}
            >
                <div className="flex items-center gap-2">
                    <button
                        type="button"
                        onClick={() => void handleExportFormatStyle()}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-base border border-default text-primary hover:border-strong transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                    >
                        <Download size={14} aria-hidden="true" />
                        {t('settings.formatter_exportStyle')}
                    </button>
                    <button
                        type="button"
                        disabled={isImportingStyle}
                        onClick={() => void handleImportFormatStyle()}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-base border border-default text-primary hover:border-strong transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                    >
                        <Upload size={14} aria-hidden="true" />
                        {t('settings.formatter_importStyle')}
                    </button>
                </div>
            </SettingRow>

            {formatStyleMessage && (
                <p
                    role={formatStyleMessage.kind === 'error' ? 'alert' : 'status'}
                    className={clsx(
                        'text-xs mt-1',
                        formatStyleMessage.kind === 'error'
                            ? 'text-accent-error'
                            : 'text-accent-success',
                    )}
                >
                    {formatStyleMessage.text}
                </p>
            )}
        </SettingSection>
    );
}
