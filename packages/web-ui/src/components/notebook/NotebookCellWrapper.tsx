import {useState} from 'react';
import type {NotebookCell} from '@/types/notebook';
import type {CellChartConfig} from '@/types/notebook';
import {useDatabase} from '@/hooks/useDatabase';
import {supportsExplain} from '@/utils/driverCapabilities';
import type {ResolvedQuery} from '@/utils/notebookVariables';
import type {CellConnectionProblem} from '@/utils/notebookCellConnection';
import {restoreFromHistory, getHistorySize} from '@/utils/notebookHistory';
import {isCellIncludedInReport} from '@/utils/notebook';
import {NotebookCellHeader} from './NotebookCellHeader';
import {SqlCell} from './SqlCell';
import {MarkdownCell} from './MarkdownCell';
import {CellHistoryPanel} from './CellHistoryPanel';

interface NotebookCellWrapperProps {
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
    isRunBusy?: boolean;
    onDuplicate?: () => void;
    canDuplicate?: boolean;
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
    dragHandleProps?: {
        onDragStart: (e: React.DragEvent) => void;
        onDragEnd: (e: React.DragEvent) => void;
        draggable: boolean;
    };
}

export function NotebookCellWrapper({
    cell,
    cells,
    index,
    totalCells,
    onUpdate,
    onDelete,
    onMoveUp,
    onMoveDown,
    onRun,
    onRunAffected,
    isRunBusy,
    onDuplicate,
    canDuplicate,
    connectionId,
    explainQuery,
    explainError,
    activeSchema,
    selectedDatabases,
    onSchemaChange,
    connectionOptions,
    connectionProblem,
    notebookConnectionId,
    onConnectionChange,
    isDragging,
    dragHandleProps,
}: NotebookCellWrapperProps) {
    const [showHistory, setShowHistory] = useState(false);
    const {getConnectionData} = useDatabase();
    const toggleQueryPlan = () => onUpdate({isQueryPlanVisible: !cell.isQueryPlanVisible});

    const handleChartConfigChange = (config: CellChartConfig | null) => {
        onUpdate({chartConfig: config});
    };

    const handleResultHeightChange = (height: number) => {
        onUpdate({resultHeight: height});
    };

    const handleRestoreHistory = (entryIndex: number) => {
        const partial = restoreFromHistory(cell, entryIndex);
        if (partial) {
            onUpdate(partial);
            setShowHistory(false);
        }
    };

    return (
        <div
            className={`bg-base border border-default rounded-lg overflow-hidden transition-opacity ${
                isDragging ? 'opacity-40' : ''
            }`}
        >
            <NotebookCellHeader
                cellType={cell.type}
                index={index}
                totalCells={totalCells}
                isPreview={cell.isPreview}
                onMoveUp={onMoveUp}
                onMoveDown={onMoveDown}
                onDelete={onDelete}
                onDuplicate={onDuplicate}
                canDuplicate={canDuplicate}
                onRun={cell.type === 'sql' ? onRun : undefined}
                onRunAffected={
                    cell.type === 'sql' && cell.content.trim() ? onRunAffected : undefined
                }
                isRunBusy={isRunBusy}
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
                    onClose={() => setShowHistory(false)}
                />
            )}

            {!cell.isCollapsed && cell.type === 'sql' ? (
                <SqlCell
                    cell={cell}
                    onContentChange={(content) => onUpdate({content})}
                    onRun={onRun}
                    onChartConfigChange={handleChartConfigChange}
                    onResultHeightChange={handleResultHeightChange}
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
                    connectionId={connectionId}
                    explainQuery={explainQuery}
                    explainError={explainError}
                    schema={activeSchema}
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
