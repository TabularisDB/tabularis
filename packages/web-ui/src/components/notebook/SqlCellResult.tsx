import {useState} from 'react';
import {useTranslation} from 'react-i18next';
import {DataGrid} from '@/components/ui/DataGrid';
import {ErrorDisplay} from '@/components/ui/ErrorDisplay';
import type {QueryResult} from '@/types/editor';
import type {CellChartConfig, CellKpiConfig, RowCountCheck} from '@/types/notebook';
import type {DialectInput} from '@/utils/sqlSplitter';
import {getRowCountCheckState} from '@/utils/notebookRowCountCheck';
import {canRenderChart, buildDefaultChartConfig} from '@/utils/notebookChart';
import {buildDefaultKpiConfig} from '@/utils/notebookKpi';
import {ResultToolbar} from './ResultToolbar';
import {ResizeHandle} from './ResizeHandle';
import {CellChart} from './CellChart';
import {CellKpi} from './CellKpi';
import {CellSectionHeader} from './CellSectionHeader';
import {RowCountCheckSection} from './RowCountCheckSection';

interface SqlCellResultProps {
    result: QueryResult | null;
    error?: string;
    executionTime?: number | null;
    isLoading?: boolean;
    chartConfig?: CellChartConfig | null;
    onChartConfigChange?: (config: CellChartConfig | null) => void;
    resultHeight?: number;
    onResultHeightChange?: (height: number) => void;
    isResultCollapsed?: boolean;
    onToggleResultCollapse: () => void;
    isChartVisible?: boolean;
    onToggleChartVisible: (visible: boolean) => void;
    kpiConfig?: CellKpiConfig | null;
    onKpiConfigChange?: (config: CellKpiConfig | null) => void;
    isKpiVisible?: boolean;
    onToggleKpiVisible?: (visible: boolean) => void;
    rowCountCheck?: RowCountCheck | null;
    /** The cell's SQL, to tell an empty result set from a statement without one. */
    sql?: string;
    /** The cell's resolved SQL dialect, for dialect-aware row count classification. */
    dialect?: DialectInput;
    onRowCountCheckChange?: (check: RowCountCheck | null) => void;
    isDisabled?: boolean;
    /** The output no longer matches the cell's SQL or the notebook parameters. */
    isOutdated?: boolean;
    /** A referenced cell loaded only part of its rows. */
    isInputPartial?: boolean;
}

export function SqlCellResult({
    result,
    error,
    executionTime,
    isLoading,
    chartConfig,
    onChartConfigChange,
    resultHeight,
    onResultHeightChange,
    isResultCollapsed,
    onToggleResultCollapse,
    isChartVisible,
    onToggleChartVisible,
    kpiConfig,
    onKpiConfigChange,
    isKpiVisible,
    onToggleKpiVisible,
    rowCountCheck,
    sql = '',
    dialect,
    onRowCountCheckChange,
    isDisabled,
    isOutdated,
    isInputPartial,
}: SqlCellResultProps) {
    const {t} = useTranslation();
    const height = resultHeight ?? 300;
    // Kept here: the section unmounts while the cell runs, this component does not.
    const [checkOpen, setCheckOpen] = useState(false);
    // Like charts, a KPI defaults to visible when a configuration was saved.
    const kpiVisible = isKpiVisible ?? !!kpiConfig;

    const handleToggleKpi = () => {
        const next = !kpiVisible;
        if (next && !kpiConfig) {
            const defaultConfig = buildDefaultKpiConfig(result);
            if (defaultConfig && onKpiConfigChange) {
                onKpiConfigChange(defaultConfig);
            }
        }
        onToggleKpiVisible?.(next);
    };

    // Changing the KPI only updates its configuration: it never runs the query.
    const kpiSection = (canConfigure: boolean) =>
        onKpiConfigChange && onToggleKpiVisible && (canConfigure || kpiConfig) ? (
            <>
                <CellSectionHeader
                    label={t('editor.notebook.sectionKpi')}
                    collapsed={!kpiVisible}
                    onToggle={handleToggleKpi}
                />
                {kpiVisible && kpiConfig && (
                    <CellKpi
                        result={result}
                        error={error}
                        config={kpiConfig}
                        onConfigChange={onKpiConfigChange}
                    />
                )}
            </>
        ) : null;

    // Shown once there is output to judge, or when a check is already set.
    const checkSection =
        onRowCountCheckChange && (rowCountCheck || result || error) ? (
            <RowCountCheckSection
                check={rowCountCheck ?? null}
                state={
                    rowCountCheck
                        ? getRowCountCheckState(rowCountCheck, {
                              sql,
                              result,
                              error,
                              isDisabled,
                              outdated: isOutdated,
                              partialInput: isInputPartial,
                              dialect,
                          })
                        : null
                }
                onChange={onRowCountCheckChange}
                open={checkOpen}
                onToggle={() => setCheckOpen((open) => !open)}
            />
        ) : null;

    if (isLoading) {
        return (
            <div
                role="status"
                className="flex min-w-0 max-w-full items-center justify-center gap-2 p-4 border-t border-default"
            >
                <div className="w-4 h-4 border-2 border-surface-secondary border-t-accent-primary rounded-full animate-spin" />
                <span className="text-xs text-muted">{t('editor.executingQuery')}</span>
            </div>
        );
    }

    if (error) {
        return (
            <>
                <div className="min-w-0 max-w-full max-h-[120px] overflow-auto border-t border-default">
                    <ErrorDisplay error={error} t={t} />
                </div>
                {checkSection}
                {kpiSection(false)}
            </>
        );
    }

    if (!result) {
        return (
            <>
                {checkSection}
                {kpiSection(false)}
            </>
        );
    }

    const chartCapable = canRenderChart(result);
    // Charts default to visible when a config was previously saved, preserving
    // the behaviour from before per-section visibility was persisted.
    const chartVisible = isChartVisible ?? !!chartConfig;

    const handleToggleChart = () => {
        const next = !chartVisible;
        if (next && !chartConfig && chartCapable) {
            const defaultConfig = buildDefaultChartConfig(result);
            if (defaultConfig && onChartConfigChange) {
                onChartConfigChange(defaultConfig);
            }
        }
        onToggleChartVisible(next);
    };

    return (
        <>
            {checkSection}
            <CellSectionHeader
                label={t('editor.notebook.sectionResults')}
                collapsed={!!isResultCollapsed}
                onToggle={onToggleResultCollapse}
            >
                <ResultToolbar result={result} executionTime={executionTime} />
            </CellSectionHeader>
            {!isResultCollapsed && (
                <>
                    <div style={{height}} className="min-w-0 max-w-full overflow-x-auto">
                        <DataGrid
                            columns={result.columns}
                            data={result.rows}
                            tableName={null}
                            pkColumns={null}
                            readonly
                        />
                    </div>
                    <ResizeHandle
                        onResize={(h) => onResultHeightChange?.(h)}
                        minHeight={100}
                        maxHeight={800}
                    />
                </>
            )}

            {chartCapable && (
                <CellSectionHeader
                    label={t('editor.notebook.sectionChart')}
                    collapsed={!chartVisible}
                    onToggle={handleToggleChart}
                />
            )}
            {chartCapable && chartVisible && chartConfig && onChartConfigChange && (
                <CellChart
                    result={result}
                    config={chartConfig}
                    onConfigChange={onChartConfigChange}
                />
            )}

            {kpiSection(result.columns.length > 0)}
        </>
    );
}
