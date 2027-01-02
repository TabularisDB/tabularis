import {useTranslation} from 'react-i18next';
import type {NotebookCell} from '@/types/notebook';
import type {CellChartConfig, CellKpiConfig, RowCountCheck} from '@/types/notebook';
import {isCellOutputOutdated} from '@/utils/notebook';
import type {ResolvedQuery} from '@/utils/notebookVariables';
import type {ReferenceSuggestion} from '@/utils/notebookAlias';
import type {DialectInput} from '@/utils/sqlSplitter';
import {SqlCellEditor} from './SqlCellEditor';
import {SqlCellResult} from './SqlCellResult';
import {SqlCellExplain} from './SqlCellExplain';

interface SqlCellProps {
    cell: NotebookCell;
    onContentChange: (content: string) => void;
    onRun: () => void;
    onChartConfigChange?: (config: CellChartConfig | null) => void;
    onResultHeightChange?: (height: number) => void;
    onToggleQueryCollapse: () => void;
    onToggleResultCollapse: () => void;
    onToggleChartVisible: (visible: boolean) => void;
    onKpiConfigChange?: (config: CellKpiConfig | null) => void;
    onToggleKpiVisible?: (visible: boolean) => void;
    onToggleQueryPlanVisible: () => void;
    onRowCountCheckChange?: (check: RowCountCheck | null) => void;
    /** The notebook parameters or a referenced cell changed since this cell last ran. */
    isInputOutdated?: boolean;
    /** A referenced cell loaded only part of its rows. */
    isInputPartial?: boolean;
    /** The SQL that ran, with the notebook parameters filled in. */
    checkedSql?: string;
    /** The cell's resolved SQL dialect, for dialect-aware row count checks. */
    dialect?: DialectInput;
    connectionId: string;
    explainQuery?: ResolvedQuery;
    explainError?: string;
    schema?: string;
    getReferenceSuggestions?: () => ReferenceSuggestion[];
}

export function SqlCell({
    cell,
    onContentChange,
    onRun,
    onChartConfigChange,
    onResultHeightChange,
    onToggleQueryCollapse,
    onToggleResultCollapse,
    onToggleChartVisible,
    onKpiConfigChange,
    onToggleKpiVisible,
    onToggleQueryPlanVisible,
    onRowCountCheckChange,
    isInputOutdated,
    isInputPartial,
    checkedSql,
    dialect,
    connectionId,
    explainQuery,
    explainError,
    schema,
    getReferenceSuggestions,
}: SqlCellProps) {
    const {t} = useTranslation();
    const unresolvedRefs = explainQuery?.unresolvedRefs ?? [];
    return (
        <div>
            <SqlCellEditor
                cellId={cell.id}
                content={cell.content}
                onContentChange={onContentChange}
                onRun={onRun}
                connectionId={connectionId}
                schema={schema}
                collapsed={cell.isQueryCollapsed}
                onToggleCollapse={onToggleQueryCollapse}
                getReferenceSuggestions={getReferenceSuggestions}
            />
            {cell.isDisabled && (
                <p
                    role="status"
                    className="px-3 py-1.5 border-t border-default bg-accent-warning/5 text-[11px] text-secondary"
                >
                    {t('editor.notebook.disabledNotice')}
                    {(cell.result || cell.error) && (
                        <> {t('editor.notebook.disabledOutputNotice')}</>
                    )}
                </p>
            )}
            <SqlCellResult
                result={cell.result ?? null}
                error={cell.error}
                executionTime={cell.executionTime}
                isLoading={cell.isLoading}
                chartConfig={cell.chartConfig}
                onChartConfigChange={onChartConfigChange}
                resultHeight={cell.resultHeight}
                onResultHeightChange={onResultHeightChange}
                isResultCollapsed={cell.isResultCollapsed}
                onToggleResultCollapse={onToggleResultCollapse}
                isChartVisible={cell.isChartVisible}
                onToggleChartVisible={onToggleChartVisible}
                kpiConfig={cell.kpiConfig}
                onKpiConfigChange={onKpiConfigChange}
                isKpiVisible={cell.isKpiVisible}
                onToggleKpiVisible={onToggleKpiVisible}
                rowCountCheck={cell.rowCountCheck}
                sql={checkedSql ?? cell.content}
                dialect={dialect}
                onRowCountCheckChange={onRowCountCheckChange}
                isDisabled={cell.isDisabled}
                isOutdated={isCellOutputOutdated(cell, isInputOutdated, connectionId)}
                isInputPartial={isInputPartial}
            />
            <SqlCellExplain
                query={explainQuery?.sql ?? cell.content}
                queryError={
                    explainError ??
                    (unresolvedRefs.length > 0
                        ? t('editor.notebook.queryPlanUnresolved', {
                              refs: [...new Set(unresolvedRefs.map((ref) => ref.match))].join(', '),
                          })
                        : undefined)
                }
                connectionId={connectionId}
                schema={schema}
                // A disabled cell sends nothing to the database, EXPLAIN included.
                visible={!!cell.isQueryPlanVisible && !cell.isDisabled}
                onToggleVisible={onToggleQueryPlanVisible}
            />
        </div>
    );
}
