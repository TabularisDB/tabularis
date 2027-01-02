import {useRef, useState} from 'react';
import type {NotebookCell} from '@/types/notebook';
import {useDatabase} from '@/hooks/useDatabase';
import {supportsExplain} from '@/utils/driverCapabilities';
import type {ResolvedQuery} from '@/utils/notebookVariables';
import type {AliasChangeCheck, ReferenceSuggestion} from '@/utils/notebookAlias';
import type {CellConnectionProblem} from '@/utils/notebookCellConnection';
import type {DialectInput} from '@/utils/sqlSplitter';
import {restoreFromHistory, getHistorySize} from '@/utils/notebookHistory';
import {isCellIncludedInReport} from '@/utils/notebook';
import {NotebookCellHeader} from './NotebookCellHeader';
import {SqlCell} from './SqlCell';
import {MarkdownCell} from './MarkdownCell';
import {CellHistoryPanel} from './CellHistoryPanel';

interface NotebookCellWrapperProps {
    controlsKey?: string | null;
    cell: NotebookCell;
    cells?: NotebookCell[];
    index: number;
    totalCells: number;
    onUpdate: (partial: Partial<NotebookCell>) => void;
    onDelete: () => void;
    onMoveUp: () => void;
    onMoveDown: () => void;
    onRun: () => void;
    onRunAffected?: () => void;
    /** Run the enabled SQL cells above or below this one. */
    onRunAbove?: () => void;
    canRunAbove?: boolean;
    onRunBelow?: () => void;
    canRunBelow?: boolean;
    isRunBusy?: boolean;
    runDisabled?: boolean;
    onDuplicate?: () => void;
    canDuplicate?: boolean;
    /** Whether this cell may take an alias, given the rest of the notebook. */
    checkAlias?: (alias: string) => AliasChangeCheck;
    /** What a `{{` typed in this cell can complete to. */
    getReferenceSuggestions?: () => ReferenceSuggestion[];
    connectionId: string;
    explainQuery?: ResolvedQuery;
    /** Why the query plan cannot be requested, such as a parameter that cannot be sent. */
    explainError?: string;
    activeSchema?: string;
    selectedDatabases?: string[];
    onSchemaChange?: (schema: string) => void;
    /** Other open connections the cell can run on. */
    connectionOptions?: ReadonlyArray<{id: string; name: string}>;
    connectionProblem?: CellConnectionProblem;
    /**
     * The notebook's own connection. A cell override equal to it, as after an
     * import into that connection, shows as the notebook connection.
     */
    notebookConnectionId?: string;
    /** `''` runs the cell on the notebook connection again. */
    onConnectionChange?: (connectionId: string) => void;
    isDragging?: boolean;
    compactControls?: boolean;
    /** The notebook parameters or a referenced cell changed since this cell last ran. */
    isInputOutdated?: boolean;
    /** A referenced cell loaded only part of its rows. */
    isInputPartial?: boolean;
    /** The cell's SQL with the notebook parameters filled in, for its row count check. */
    checkedSql?: string;
    /** The cell's resolved SQL dialect, for dialect-aware row count checks. */
    dialect?: DialectInput;
    dragHandleProps?: {
        onDragStart: (e: React.DragEvent) => void;
        onDragEnd: (e: React.DragEvent) => void;
        draggable: boolean;
    };
}

// Only this subtree resets when the tab loses ownership of its actions.
function CellControls({
    cell,
    toggleQueryPlan,
    index,
    totalCells,
    onUpdate,
    onDelete,
    onMoveUp,
    onMoveDown,
    onRun,
    onRunAffected,
    onRunAbove,
    canRunAbove,
    onRunBelow,
    canRunBelow,
    isRunBusy,
    runDisabled,
    onDuplicate,
    canDuplicate,
    checkAlias,
    connectionId,
    activeSchema,
    selectedDatabases,
    onSchemaChange,
    connectionOptions,
    connectionProblem,
    notebookConnectionId,
    onConnectionChange,
    compactControls,
    dragHandleProps,
}: NotebookCellWrapperProps & {toggleQueryPlan: () => void}) {
    const historyTrigger = useRef<HTMLButtonElement>(null);
    const [showHistory, setShowHistory] = useState(false);
    const {getConnectionData} = useDatabase();

    const handleRestoreHistory = (entryIndex: number) => {
        const partial = restoreFromHistory(cell, entryIndex);
        if (partial) {
            onUpdate(partial);
            setShowHistory(false);
        }
    };

    return (
        <>
            <NotebookCellHeader
                cellType={cell.type}
                index={index}
                totalCells={totalCells}
                isPreview={cell.isPreview}
                onMoveUp={onMoveUp}
                onMoveDown={onMoveDown}
                onDelete={onDelete}
                compactControls={compactControls}
                historyOpen={showHistory}
                historyTrigger={historyTrigger}
                onDuplicate={onDuplicate}
                canDuplicate={canDuplicate}
                onRun={cell.type === 'sql' ? onRun : undefined}
                onRunAffected={
                    cell.type === 'sql' && cell.content.trim() ? onRunAffected : undefined
                }
                onRunAbove={onRunAbove}
                canRunAbove={canRunAbove}
                onRunBelow={onRunBelow}
                canRunBelow={canRunBelow}
                isRunBusy={isRunBusy}
                runDisabled={runDisabled}
                onTogglePreview={
                    cell.type === 'markdown'
                        ? () => onUpdate({isPreview: !cell.isPreview})
                        : undefined
                }
                isLoading={cell.isLoading}
                activeSchema={activeSchema}
                selectedDatabases={selectedDatabases}
                onSchemaChange={onSchemaChange}
                cellConnectionId={
                    cell.connectionId === notebookConnectionId ? undefined : cell.connectionId
                }
                connectionOptions={connectionOptions}
                connectionProblem={connectionProblem}
                onConnectionChange={cell.type === 'sql' ? onConnectionChange : undefined}
                dragHandleProps={dragHandleProps}
                isParallel={cell.isParallel}
                onToggleParallel={
                    cell.type === 'sql' ? () => onUpdate({isParallel: !cell.isParallel}) : undefined
                }
                isDisabled={cell.type === 'sql' && !!cell.isDisabled}
                onToggleDisabled={
                    cell.type === 'sql'
                        ? () => onUpdate({isDisabled: cell.isDisabled ? undefined : true})
                        : undefined
                }
                historyCount={cell.type === 'sql' ? getHistorySize(cell) : undefined}
                onToggleHistory={cell.type === 'sql' ? () => setShowHistory((v) => !v) : undefined}
                isQueryPlanVisible={cell.isQueryPlanVisible}
                onToggleQueryPlan={
                    cell.type === 'sql' &&
                    supportsExplain(getConnectionData(connectionId)?.capabilities)
                        ? toggleQueryPlan
                        : undefined
                }
                isCollapsed={cell.isCollapsed}
                onToggleCollapse={() => onUpdate({isCollapsed: !cell.isCollapsed})}
                cellName={cell.name}
                onNameChange={(name) => onUpdate({name: name || undefined})}
                cellAlias={cell.alias}
                onAliasCommit={
                    checkAlias
                        ? (alias) => {
                              const check = checkAlias(alias);
                              if (check.ok && check.alias !== cell.alias) {
                                  onUpdate({alias: check.alias});
                              }
                              return check;
                          }
                        : undefined
                }
                cellContent={cell.content}
                includeInReport={isCellIncludedInReport(cell)}
                onToggleIncludeInReport={() =>
                    onUpdate({includeInReport: !isCellIncludedInReport(cell)})
                }
            />

            {showHistory && cell.type === 'sql' && (
                <CellHistoryPanel
                    history={cell.history ?? []}
                    onRestore={handleRestoreHistory}
                    onClose={(restoreFocus) => {
                        setShowHistory(false);
                        if (restoreFocus) historyTrigger.current?.focus({preventScroll: true});
                    }}
                />
            )}
        </>
    );
}

export function NotebookCellWrapper(props: NotebookCellWrapperProps) {
    const {
        cell,
        cells,
        onUpdate,
        onRun,
        connectionId,
        explainQuery,
        explainError,
        activeSchema,
        isDragging,
        getReferenceSuggestions,
        isInputOutdated,
        isInputPartial,
        checkedSql,
        dialect,
    } = props;
    const toggleQueryPlan = () => onUpdate({isQueryPlanVisible: !cell.isQueryPlanVisible});
    return (
        <div
            className={`notebook-cell min-w-0 max-w-full bg-base border border-default rounded-lg overflow-hidden transition-opacity ${
                isDragging ? 'opacity-40' : ''
            }`}
        >
            <CellControls key={props.controlsKey} {...props} toggleQueryPlan={toggleQueryPlan} />
            {!cell.isCollapsed && cell.type === 'sql' ? (
                <SqlCell
                    cell={cell}
                    onContentChange={(content) => onUpdate({content})}
                    onRun={onRun}
                    onChartConfigChange={(chartConfig) => onUpdate({chartConfig})}
                    onResultHeightChange={(resultHeight) => onUpdate({resultHeight})}
                    onToggleQueryCollapse={() =>
                        onUpdate({isQueryCollapsed: !cell.isQueryCollapsed})
                    }
                    onToggleResultCollapse={() =>
                        onUpdate({isResultCollapsed: !cell.isResultCollapsed})
                    }
                    onToggleChartVisible={(visible) => onUpdate({isChartVisible: visible})}
                    onKpiConfigChange={(config) => onUpdate({kpiConfig: config})}
                    onToggleKpiVisible={(visible) => onUpdate({isKpiVisible: visible})}
                    onToggleQueryPlanVisible={toggleQueryPlan}
                    onRowCountCheckChange={(rowCountCheck) => onUpdate({rowCountCheck})}
                    isInputOutdated={isInputOutdated}
                    isInputPartial={isInputPartial}
                    checkedSql={checkedSql}
                    dialect={dialect}
                    connectionId={connectionId}
                    explainQuery={explainQuery}
                    explainError={explainError}
                    schema={activeSchema}
                    getReferenceSuggestions={getReferenceSuggestions}
                />
            ) : !cell.isCollapsed ? (
                <MarkdownCell
                    cell={cell}
                    cells={cells}
                    onContentChange={(content) => onUpdate({content})}
                    onTogglePreview={() => onUpdate({isPreview: !cell.isPreview})}
                />
            ) : null}
        </div>
    );
}
