import {useState} from 'react';
import {Select} from '@/components/ui/Select';
import {useTranslation} from 'react-i18next';
import {Monitor, Code2} from 'lucide-react';
import clsx from 'clsx';
import {usePlatformCapabilities} from '@/hooks/usePlatformCapabilities';
import {INTERFACE_SCALE_OPTIONS, normalizeInterfaceScale} from '@/utils/interfaceScale';
import {useSettings} from '@/hooks/useSettings';
import {
    EDITOR_FONT_SIZE_DEFAULT,
    EDITOR_FONT_SIZE_MAX,
    EDITOR_FONT_SIZE_MIN,
} from '@/utils/editorFontSize';
import {useTheme} from '@/hooks/useTheme';
import {resolveTabLayout} from '@/utils/tabLayout';
import {disabledSmellRules, SQL_SMELL_RULES, toggleSmellRule} from '@/utils/sqlSmells/analyze';
import {DEFAULT_RESULT_FONT_FAMILY, RESULT_FONT_INHERIT, getFontCSS} from '@/utils/settings';
import {
    SettingSection,
    SettingRow,
    SettingToggle,
    SettingButtonGroup,
    SettingSlider,
} from './SettingControls';
import {FontPicker} from './FontPicker';
import {ThemePicker} from './ThemePicker';
import {ThemeManager} from './ThemeManager';
import {ResultColorsSection} from './ResultColorsSection';
import {SqlFormatStyleSection} from './SqlFormatStyleSection';

export function AppearanceTab({initialTab = 'general'}: {initialTab?: 'general' | 'editor'}) {
    const {t} = useTranslation();
    const {settings, updateSetting} = useSettings();
    const disabledRules = disabledSmellRules(settings.sqlSmellsDisabledRules);
    const platform = usePlatformCapabilities();
    const {allThemes} = useTheme();
    const [subTab, setSubTab] = useState(initialTab);
    // Font size is applied app-wide on release; while dragging we only preview it,
    // so the layout (and the slider under the cursor) stays put.
    const [fontSizeDraft, setFontSizeDraft] = useState<number | null>(null);

    return (
        <div>
            {/* Sub-tab switcher */}
            <div className="flex gap-1 p-1 bg-surface-secondary/40 rounded-xl border border-default w-fit mb-6">
                <button
                    data-setting={t('settings.appearance_general')}
                    onClick={() => setSubTab('general')}
                    className={clsx(
                        'flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-colors',
                        subTab === 'general'
                            ? 'bg-elevated text-primary shadow-sm'
                            : 'text-muted hover:text-primary',
                    )}
                >
                    <Monitor size={15} />
                    {t('settings.appearance_general')}
                </button>
                <button
                    data-setting={t('settings.appearance_sqlEditor')}
                    onClick={() => setSubTab('editor')}
                    className={clsx(
                        'flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-colors',
                        subTab === 'editor'
                            ? 'bg-elevated text-primary shadow-sm'
                            : 'text-muted hover:text-primary',
                    )}
                >
                    <Code2 size={15} />
                    {t('settings.appearance_sqlEditor')}
                </button>
            </div>

            {/* General sub-tab */}
            {subTab === 'general' && (
                <>
                    <SettingSection title={t('settings.interfaceScale')}>
                        <SettingRow
                            label={t('settings.interfaceScale')}
                            description={t('settings.interfaceScaleDesc')}
                        >
                            {platform.setInterfaceScale ? (
                                <Select
                                    ariaLabel={t('settings.interfaceScale')}
                                    variant="form"
                                    className="min-w-[6rem]"
                                    value={String(normalizeInterfaceScale(settings.interfaceScale))}
                                    options={INTERFACE_SCALE_OPTIONS.map(String)}
                                    labels={Object.fromEntries(
                                        INTERFACE_SCALE_OPTIONS.map((value) => [
                                            String(value),
                                            `${value}%`,
                                        ]),
                                    )}
                                    onChange={(value) =>
                                        void updateSetting('interfaceScale', Number(value))
                                    }
                                />
                            ) : (
                                <p className="text-sm text-secondary">
                                    {t('settings.interfaceScaleBrowser')}
                                </p>
                            )}
                        </SettingRow>
                    </SettingSection>

                    <ThemeManager />

                    <SettingSection title={t('settings.fontFamily')}>
                        <div className="py-3">
                            <FontPicker
                                value={settings.fontFamily ?? 'System'}
                                onChange={(f) => updateSetting('fontFamily', f)}
                                getPreviewCSS={(name) =>
                                    name === 'System' ? 'var(--font-base)' : `"${name}", ${name}`
                                }
                                inputId="custom-font-input"
                            />
                        </div>
                    </SettingSection>

                    <SettingSection title={t('settings.fontSize')}>
                        <SettingRow
                            settingId="settings.fontSizeLabel"
                            label={t('settings.fontSizeLabel')}
                            description={t('settings.fontSizeDesc')}
                        >
                            <SettingSlider
                                value={settings.fontSize || 14}
                                onChange={(v) => updateSetting('fontSize', v)}
                                onDraftChange={setFontSizeDraft}
                                min={10}
                                max={20}
                                step={1}
                                formatValue={(v) => `${v}px`}
                            />
                        </SettingRow>
                        <div className="bg-base border border-default rounded-lg p-4 mt-2">
                            <p className="text-xs text-muted mb-2">{t('settings.preview')}:</p>
                            <p
                                className="text-primary"
                                style={{
                                    fontSize: `${fontSizeDraft ?? (settings.fontSize || 14)}px`,
                                }}
                            >
                                Aa Bb Cc 123 - {t('settings.fontPreviewText')}
                            </p>
                        </div>
                    </SettingSection>

                    <SettingSection title={t('settings.tabLayout.title')}>
                        <SettingRow
                            label={t('settings.tabLayout.label')}
                            description={t('settings.tabLayout.description')}
                        >
                            <SettingButtonGroup
                                value={resolveTabLayout(settings.tabLayout)}
                                onChange={(v) => updateSetting('tabLayout', v)}
                                options={[
                                    {
                                        value: 'horizontal',
                                        label: t('settings.tabLayout.horizontal'),
                                    },
                                    {value: 'vertical', label: t('settings.tabLayout.vertical')},
                                ]}
                            />
                        </SettingRow>
                    </SettingSection>

                    <SettingSection title={t('settings.connectionColor.title')}>
                        <SettingRow
                            label={t('settings.connectionColor.bottomBar')}
                            description={t('settings.connectionColor.bottomBarDesc')}
                        >
                            <SettingToggle
                                checked={settings.connectionColorBar ?? false}
                                onChange={(v) => updateSetting('connectionColorBar', v)}
                            />
                        </SettingRow>
                    </SettingSection>

                    <SettingSection title={t('settings.dataGrid.title')}>
                        <SettingRow
                            label={t('settings.dataGrid.stickyHeaders')}
                            description={t('settings.dataGrid.stickyHeadersDesc')}
                        >
                            <SettingToggle
                                checked={settings.stickyColumnHeaders ?? true}
                                onChange={(v) => updateSetting('stickyColumnHeaders', v)}
                            />
                        </SettingRow>
                        <SettingRow
                            label={t('settings.dataGrid.scrollToClickedCell')}
                            description={t('settings.dataGrid.scrollToClickedCellDesc')}
                        >
                            <SettingToggle
                                checked={settings.scrollToClickedCell ?? true}
                                onChange={(v) => updateSetting('scrollToClickedCell', v)}
                            />
                        </SettingRow>
                        <SettingRow
                            label={t('settings.dataGrid.zebraStripes')}
                            description={t('settings.dataGrid.zebraStripesDesc')}
                        >
                            <SettingToggle
                                checked={settings.resultZebraStripes ?? false}
                                onChange={(v) => updateSetting('resultZebraStripes', v)}
                            />
                        </SettingRow>
                        <SettingRow
                            label={t('settings.dataGrid.rowDensity')}
                            description={t('settings.dataGrid.rowDensityDesc')}
                        >
                            <SettingButtonGroup
                                value={
                                    settings.resultGridDensity === 'compact'
                                        ? 'compact'
                                        : 'comfortable'
                                }
                                onChange={(v) => updateSetting('resultGridDensity', v)}
                                options={[
                                    {
                                        value: 'comfortable',
                                        label: t('settings.dataGrid.rowDensityComfortable'),
                                    },
                                    {
                                        value: 'compact',
                                        label: t('settings.dataGrid.rowDensityCompact'),
                                    },
                                ]}
                            />
                        </SettingRow>
                        <SettingRow
                            label={t('settings.dataGrid.toolbarPosition')}
                            description={t('settings.dataGrid.toolbarPositionDesc')}
                        >
                            <SettingButtonGroup
                                value={
                                    settings.resultToolbarPosition === 'bottom' ? 'bottom' : 'top'
                                }
                                onChange={(v) => updateSetting('resultToolbarPosition', v)}
                                options={[
                                    {
                                        value: 'top',
                                        label: t('settings.dataGrid.toolbarPositionTop'),
                                    },
                                    {
                                        value: 'bottom',
                                        label: t('settings.dataGrid.toolbarPositionBottom'),
                                    },
                                ]}
                            />
                        </SettingRow>
                        <SettingRow
                            label={t('settings.dataGrid.defaultSortDirection')}
                            description={t('settings.dataGrid.defaultSortDirectionDesc')}
                        >
                            <SettingButtonGroup
                                value={settings.defaultSortDirection ?? 'asc'}
                                onChange={(v) => updateSetting('defaultSortDirection', v)}
                                options={[
                                    {
                                        value: 'asc',
                                        label: t('settings.dataGrid.sortAscending'),
                                    },
                                    {
                                        value: 'desc',
                                        label: t('settings.dataGrid.sortDescending'),
                                    },
                                ]}
                            />
                        </SettingRow>
                        <SettingRow
                            label={t('settings.dataGrid.rememberTableLayout')}
                            description={t('settings.dataGrid.rememberTableLayoutDesc')}
                        >
                            <SettingToggle
                                checked={settings.rememberTableLayout ?? true}
                                onChange={(v) => updateSetting('rememberTableLayout', v)}
                            />
                        </SettingRow>
                        <div className="py-3" data-setting={t('settings.dataGrid.fontFamily')}>
                            <p className="text-sm text-primary">
                                {t('settings.dataGrid.fontFamily')}
                            </p>
                            <p className="text-xs text-muted mb-3">
                                {t('settings.dataGrid.fontFamilyDesc')}
                            </p>
                            <FontPicker
                                value={settings.resultFontFamily ?? DEFAULT_RESULT_FONT_FAMILY}
                                onChange={(f) => updateSetting('resultFontFamily', f)}
                                getPreviewCSS={getFontCSS}
                                inputId="custom-result-font-input"
                                inheritOption={{
                                    value: RESULT_FONT_INHERIT,
                                    label: t('settings.dataGrid.fontSameAsInterface'),
                                    previewCSS: 'var(--font-base)',
                                }}
                            />
                        </div>
                    </SettingSection>

                    <ResultColorsSection />
                </>
            )}

            {/* Editor sub-tab */}
            {subTab === 'editor' && (
                <>
                    <SettingSection title={t('settings.appearance_editorTheme')}>
                        <p className="text-xs text-muted mb-3">
                            {t('settings.appearance_editorThemeDesc')}
                        </p>
                        <div className="py-1">
                            <ThemePicker
                                value={settings.editorTheme ?? ''}
                                onChange={(id) => updateSetting('editorTheme', id)}
                                themes={allThemes}
                                showSameAsApp
                            />
                        </div>
                    </SettingSection>

                    <SettingSection title={t('settings.appearance_editorFontFamily')}>
                        <div className="py-3">
                            <FontPicker
                                value={settings.editorFontFamily ?? 'JetBrains Mono'}
                                onChange={(f) => updateSetting('editorFontFamily', f)}
                                getPreviewCSS={getFontCSS}
                                inputId="custom-editor-font-input"
                            />
                        </div>
                    </SettingSection>

                    <SettingSection title={t('settings.appearance_editorFontSize')}>
                        <SettingRow label={t('settings.appearance_editorFontSize')}>
                            <SettingSlider
                                value={settings.editorFontSize ?? EDITOR_FONT_SIZE_DEFAULT}
                                onChange={(v) => updateSetting('editorFontSize', v)}
                                min={EDITOR_FONT_SIZE_MIN}
                                max={EDITOR_FONT_SIZE_MAX}
                                step={1}
                                formatValue={(v) => `${v}px`}
                            />
                        </SettingRow>

                        <SettingRow label={t('settings.appearance_editorLineHeight')}>
                            <SettingSlider
                                value={settings.editorLineHeight ?? 1.5}
                                onChange={(v) => updateSetting('editorLineHeight', v)}
                                min={1.0}
                                max={2.5}
                                step={0.1}
                                formatValue={(v) => v.toFixed(1)}
                            />
                        </SettingRow>
                    </SettingSection>

                    <SettingSection title={t('settings.appearance_editorTabSize')}>
                        <SettingRow label={t('settings.appearance_editorTabSize')}>
                            <SettingButtonGroup
                                value={settings.editorTabSize ?? 2}
                                onChange={(v) => updateSetting('editorTabSize', v)}
                                options={[
                                    {value: 2, label: '2'},
                                    {value: 4, label: '4'},
                                    {value: 8, label: '8'},
                                ]}
                                mono
                            />
                        </SettingRow>
                    </SettingSection>

                    <SettingSection title={t('settings.appearance_editorWordWrap')}>
                        <SettingRow
                            label={t('settings.appearance_editorWordWrap')}
                            description={t('settings.appearance_editorWordWrapDesc')}
                        >
                            <SettingToggle
                                checked={settings.editorWordWrap ?? true}
                                onChange={(v) => updateSetting('editorWordWrap', v)}
                            />
                        </SettingRow>

                        <SettingRow
                            label={t('settings.appearance_editorRenderWhitespace')}
                            description={t('settings.appearance_editorRenderWhitespaceDesc')}
                        >
                            <SettingButtonGroup
                                value={settings.editorRenderWhitespace ?? 'selection'}
                                onChange={(value) => updateSetting('editorRenderWhitespace', value)}
                                options={[
                                    {value: 'none', label: t('settings.appearance_whitespaceNone')},
                                    {
                                        value: 'selection',
                                        label: t('settings.appearance_whitespaceSelection'),
                                    },
                                    {value: 'all', label: t('settings.appearance_whitespaceAll')},
                                ]}
                            />
                        </SettingRow>

                        <SettingRow
                            label={t('settings.appearance_editorHighlightInvisibleCharacters')}
                            description={t(
                                'settings.appearance_editorHighlightInvisibleCharactersDesc',
                            )}
                        >
                            <SettingToggle
                                checked={settings.editorHighlightInvisibleCharacters ?? true}
                                onChange={(v) =>
                                    updateSetting('editorHighlightInvisibleCharacters', v)
                                }
                            />
                        </SettingRow>

                        <SettingRow
                            label={t('settings.appearance_editorMinimap')}
                            description={t('settings.appearance_editorMinimapDesc')}
                        >
                            <SettingToggle
                                checked={settings.editorMinimap ?? false}
                                onChange={(v) => updateSetting('editorMinimap', v)}
                            />
                        </SettingRow>

                        <SettingRow
                            label={t('settings.appearance_editorShowLineNumbers')}
                            description={t('settings.appearance_editorShowLineNumbersDesc')}
                        >
                            <SettingToggle
                                checked={settings.editorShowLineNumbers ?? true}
                                onChange={(v) => updateSetting('editorShowLineNumbers', v)}
                            />
                        </SettingRow>

                        <SettingRow
                            label={t('settings.appearance_editorAcceptSuggestionOnEnter')}
                            description={t('settings.appearance_editorAcceptSuggestionOnEnterDesc')}
                        >
                            <SettingToggle
                                checked={settings.editorAcceptSuggestionOnEnter ?? true}
                                onChange={(v) => updateSetting('editorAcceptSuggestionOnEnter', v)}
                            />
                        </SettingRow>
                        <SettingRow
                            label={t('settings.appearance_editorVimMode')}
                            description={t('settings.appearance_editorVimModeDesc')}
                        >
                            <SettingToggle
                                checked={settings.editorVimMode ?? false}
                                onChange={(v) => updateSetting('editorVimMode', v)}
                            />
                        </SettingRow>
                    </SettingSection>

                    <SettingSection title={t('settings.autocomplete_title')}>
                        <SettingRow
                            settingId="settings.autocomplete_keywordCase"
                            label={t('settings.autocomplete_keywordCase')}
                            description={t('settings.autocomplete_keywordCaseDesc')}
                        >
                            <SettingButtonGroup
                                value={settings.autocompleteKeywordCase ?? 'match'}
                                onChange={(v) => updateSetting('autocompleteKeywordCase', v)}
                                options={[
                                    {
                                        value: 'match',
                                        label: t('settings.autocomplete_keywordCaseMatch'),
                                    },
                                    {value: 'upper', label: 'UPPER'},
                                    {value: 'lower', label: 'lower'},
                                ]}
                                mono
                            />
                        </SettingRow>
                    </SettingSection>

                    <SettingSection title={t('settings.diagnostics_title')}>
                        <SettingRow
                            label={t('settings.diagnostics_enabled')}
                            description={t('settings.diagnostics_enabledDesc')}
                        >
                            <SettingToggle
                                checked={settings.sqlDiagnosticsEnabled ?? false}
                                onChange={(v) => updateSetting('sqlDiagnosticsEnabled', v)}
                            />
                        </SettingRow>
                        <SettingRow
                            label={t('settings.smells_enabled')}
                            description={t('settings.smells_enabledDesc')}
                        >
                            <SettingToggle
                                checked={settings.sqlSmellsEnabled ?? false}
                                onChange={(v) => updateSetting('sqlSmellsEnabled', v)}
                            />
                        </SettingRow>
                        {settings.sqlSmellsEnabled &&
                            SQL_SMELL_RULES.map((rule) => (
                                <SettingRow key={rule} label={t(`settings.smells_rule_${rule}`)}>
                                    <SettingToggle
                                        checked={!disabledRules.includes(rule)}
                                        onChange={(on) =>
                                            updateSetting(
                                                'sqlSmellsDisabledRules',
                                                toggleSmellRule(disabledRules, rule, on),
                                            )
                                        }
                                    />
                                </SettingRow>
                            ))}
                    </SettingSection>

                    <SqlFormatStyleSection />
                </>
            )}
        </div>
    );
}
