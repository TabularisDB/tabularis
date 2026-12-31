import {memo, useContext, useState} from 'react';
import {DiagramVisibilityContext} from '@/contexts/DiagramVisibilityContext';
import {Select} from '@/components/ui/Select';
import {Handle, Position, type Node, type NodeProps} from '@xyflow/react';
import {X} from 'lucide-react';
import {isRtl} from '@/utils/direction';
import {useTranslation} from 'react-i18next';
import clsx from 'clsx';

const AGGREGATION_FUNCTIONS = ['', 'COUNT', 'COUNT_DISTINCT', 'SUM', 'AVG', 'MIN', 'MAX'];
const AGGREGATION_LABELS: Record<string, string> = {
    COUNT_DISTINCT: 'COUNT DISTINCT',
};

export interface ColumnAggregation {
    function?: 'COUNT' | 'SUM' | 'AVG' | 'MIN' | 'MAX' | 'COUNT_DISTINCT';
    alias?: string;
    order?: number; // Position in SELECT clause
}

export interface ColumnAlias {
    alias?: string;
    order?: number; // Position in SELECT clause
}

export interface TableNodeData extends Record<string, unknown> {
    label: string;
    schema?: string | null;
    columns: {name: string; type: string}[];
    selectedColumns: Record<string, boolean>;
    columnAggregations: Record<string, ColumnAggregation>;
    columnAliases: Record<string, ColumnAlias>;
    onColumnCheck: (column: string, checked: boolean) => void;
    onColumnAggregation: (column: string, aggregation: ColumnAggregation) => void;
    onColumnAlias: (column: string, alias: string, order?: number) => void;
    onDelete?: () => void;
}

export type TableNode = Node<TableNodeData, 'table'>;

export const TableNodeComponent = memo(({data}: NodeProps<TableNode>) => {
    const {t} = useTranslation();
    const visible = useContext(DiagramVisibilityContext);
    const [expandedColumn, setExpandedColumn] = useState<string | null>(null);
    if (!visible && expandedColumn !== null) setExpandedColumn(null);

    return (
        <div className="bg-surface-secondary border border-strong rounded shadow-lg min-w-[200px] overflow-hidden">
            <div className="bg-elevated px-3 py-2 text-sm font-semibold text-primary border-b border-strong flex items-center gap-2 relative">
                <div className="w-2 h-2 rounded-full bg-accent-primary" />
                {data.label}
                {data.onDelete && (
                    <button
                        onClick={data.onDelete}
                        className="absolute top-1.5 right-1.5 text-muted hover:text-accent-error hover:bg-accent-error/10 p-1 rounded transition-colors"
                        title={t('sidebar.deleteTable')}
                    >
                        <X size={14} />
                    </button>
                )}
            </div>
            <div className="p-2 flex flex-col gap-1 max-h-[300px] overflow-y-auto custom-scrollbar">
                {data.columns.map((col) => {
                    const isExpanded = expandedColumn === col.name;
                    const aggregation = data.columnAggregations?.[col.name];
                    const columnAlias = data.columnAliases?.[col.name];

                    return (
                        <div key={col.name} className="group relative">
                            <div className="flex items-center justify-between text-xs text-secondary hover:text-primary py-0.5 px-2">
                                <div className="flex items-center gap-2 flex-1 select-none">
                                    <input
                                        type="checkbox"
                                        aria-label={`${data.label}.${col.name}`}
                                        className="rounded border-strong bg-surface-tertiary text-accent focus:ring-0 w-3 h-3 cursor-pointer"
                                        checked={!!data.selectedColumns[col.name]}
                                        onChange={(e) =>
                                            data.onColumnCheck(col.name, e.target.checked)
                                        }
                                        onClick={(e) => e.stopPropagation()}
                                    />
                                    <button
                                        type="button"
                                        aria-expanded={isExpanded}
                                        className="truncate text-left cursor-pointer hover:text-accent-secondary transition-colors rounded-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                                        onClick={() =>
                                            setExpandedColumn(isExpanded ? null : col.name)
                                        }
                                    >
                                        {col.name}
                                    </button>
                                    {aggregation?.function && (
                                        <span className="text-accent-secondary text-[9px] font-mono bg-accent-secondary/10 px-1 rounded">
                                            {aggregation.function}
                                        </span>
                                    )}
                                    {columnAlias?.alias && (
                                        <span className="text-accent-success text-[9px] font-mono bg-accent-success/10 px-1 rounded">
                                            as {columnAlias.alias}
                                        </span>
                                    )}
                                    <span className="text-surface-tertiary text-[10px] ml-auto font-mono">
                                        {col.type}
                                    </span>
                                </div>
                                <button
                                    onClick={() => setExpandedColumn(isExpanded ? null : col.name)}
                                    className={clsx(
                                        'ml-2 text-muted transition-colors p-0.5 rounded opacity-0 group-hover:opacity-100',
                                        isExpanded
                                            ? 'bg-accent-secondary/20 text-accent-secondary !opacity-100'
                                            : 'hover:text-accent-secondary',
                                    )}
                                    title={
                                        isExpanded
                                            ? t('queryBuilder.closeOptions', {
                                                  defaultValue: 'Close options',
                                              })
                                            : t('queryBuilder.columnOptions', {
                                                  defaultValue: 'Column options',
                                              })
                                    }
                                >
                                    <span className="text-[10px]">{isExpanded ? '✕' : '⚙'}</span>
                                </button>
                                <Handle
                                    type="source"
                                    position={Position.Right}
                                    id={col.name}
                                    className="!w-2.5 !h-2.5 !bg-accent-secondary !border !border-strong !right-[-5px] !opacity-0 group-hover:!opacity-80 transition-opacity"
                                />
                                <Handle
                                    type="target"
                                    position={Position.Left}
                                    id={col.name}
                                    className="!w-2.5 !h-2.5 !bg-accent-secondary !border !border-strong !left-[-5px] !opacity-0 group-hover:!opacity-80 transition-opacity"
                                />
                            </div>

                            {isExpanded && (
                                <div
                                    dir={isRtl() ? 'rtl' : 'ltr'}
                                    className="ml-5 mt-1 p-2 bg-elevated rounded border border-strong space-y-2 relative z-50 shadow-2xl"
                                >
                                    <div className="text-[10px] text-secondary font-semibold mb-1">
                                        {t('queryBuilder.aggregation', {
                                            defaultValue: 'AGGREGATION',
                                        })}
                                    </div>
                                    <Select
                                        variant="nano"
                                        ariaLabel={t('queryBuilder.aggregation', {
                                            defaultValue: 'AGGREGATION',
                                        })}
                                        className="nodrag nowheel"
                                        value={aggregation?.function || ''}
                                        searchable={false}
                                        options={AGGREGATION_FUNCTIONS}
                                        labels={{
                                            ...AGGREGATION_LABELS,
                                            '': t('queryBuilder.noAggregation', {
                                                defaultValue: 'None',
                                            }),
                                        }}
                                        onChange={(value) => {
                                            // If "None" is selected, set function to undefined
                                            const func =
                                                value === ''
                                                    ? undefined
                                                    : (value as ColumnAggregation['function']);
                                            data.onColumnAggregation(col.name, {
                                                ...aggregation,
                                                function: func,
                                            });
                                        }}
                                    />

                                    {aggregation?.function && (
                                        <>
                                            <div className="text-[10px] text-secondary font-semibold mb-1 mt-2">
                                                {t('queryBuilder.aggregationAlias', {
                                                    defaultValue: 'AGGREGATION ALIAS',
                                                })}
                                            </div>
                                            <input
                                                autoCorrect="off"
                                                autoCapitalize="off"
                                                autoComplete="off"
                                                spellCheck={false}
                                                type="text"
                                                placeholder={t(
                                                    'queryBuilder.aggregationAliasExample',
                                                    {defaultValue: 'e.g., total_count'},
                                                )}
                                                value={aggregation?.alias || ''}
                                                onChange={(e) => {
                                                    data.onColumnAggregation(col.name, {
                                                        ...aggregation,
                                                        alias: e.target.value,
                                                    });
                                                }}
                                                className="w-full bg-surface-secondary border border-strong rounded px-2 py-1 text-[10px] text-secondary placeholder:text-muted"
                                            />
                                            <div className="text-[10px] text-secondary font-semibold mb-1 mt-2">
                                                {t('queryBuilder.position', {
                                                    defaultValue: 'POSITION',
                                                })}
                                            </div>
                                            <input
                                                autoCorrect="off"
                                                autoCapitalize="off"
                                                autoComplete="off"
                                                spellCheck={false}
                                                type="number"
                                                min="1"
                                                placeholder={t('queryBuilder.positionExample', {
                                                    defaultValue: 'e.g., 1',
                                                })}
                                                value={aggregation?.order || ''}
                                                onChange={(e) => {
                                                    const order = e.target.value
                                                        ? parseInt(e.target.value)
                                                        : undefined;
                                                    data.onColumnAggregation(col.name, {
                                                        ...aggregation,
                                                        order,
                                                    });
                                                }}
                                                className="w-full bg-surface-secondary border border-strong rounded px-2 py-1 text-[10px] text-secondary placeholder:text-muted"
                                            />
                                        </>
                                    )}

                                    {!aggregation?.function && (
                                        <>
                                            <div className="text-[10px] text-secondary font-semibold mb-1 mt-2">
                                                {t('queryBuilder.columnAlias', {
                                                    defaultValue: 'COLUMN ALIAS',
                                                })}
                                            </div>
                                            <input
                                                autoCorrect="off"
                                                autoCapitalize="off"
                                                autoComplete="off"
                                                spellCheck={false}
                                                type="text"
                                                placeholder={t('queryBuilder.columnAliasExample', {
                                                    defaultValue: 'e.g., user_name',
                                                })}
                                                value={columnAlias?.alias || ''}
                                                onChange={(e) => {
                                                    data.onColumnAlias(
                                                        col.name,
                                                        e.target.value,
                                                        columnAlias?.order,
                                                    );
                                                }}
                                                className="w-full bg-surface-secondary border border-strong rounded px-2 py-1 text-[10px] text-secondary placeholder:text-muted"
                                            />
                                            <div className="text-[10px] text-secondary font-semibold mb-1 mt-2">
                                                {t('queryBuilder.position', {
                                                    defaultValue: 'POSITION',
                                                })}
                                            </div>
                                            <input
                                                autoCorrect="off"
                                                autoCapitalize="off"
                                                autoComplete="off"
                                                spellCheck={false}
                                                type="number"
                                                min="1"
                                                placeholder={t('queryBuilder.positionExample', {
                                                    defaultValue: 'e.g., 1',
                                                })}
                                                value={columnAlias?.order || ''}
                                                onChange={(e) => {
                                                    const order = e.target.value
                                                        ? parseInt(e.target.value)
                                                        : undefined;
                                                    data.onColumnAlias(
                                                        col.name,
                                                        columnAlias?.alias || '',
                                                        order,
                                                    );
                                                }}
                                                className="w-full bg-surface-secondary border border-strong rounded px-2 py-1 text-[10px] text-secondary placeholder:text-muted"
                                            />
                                        </>
                                    )}
                                </div>
                            )}
                        </div>
                    );
                })}
            </div>
        </div>
    );
});
