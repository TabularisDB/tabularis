import {useTranslation} from 'react-i18next';
import {X} from 'lucide-react';
import type {Connection, Edge, Node} from '@xyflow/react';
import type {TableNodeData} from './TableNode';
import type {JoinType} from './JoinEdge';
import {Select} from './Select';
import {collectTableAliases} from '@/utils/visualQuery';

const JOIN_TYPES: JoinType[] = ['INNER', 'LEFT', 'RIGHT', 'FULL OUTER', 'CROSS'];

export interface JoinDraft {
    source?: {id: string; name: string};
    target?: {id: string; name: string};
    type?: JoinType;
}

interface QueryTablesProps {
    nodes: Node<TableNodeData>[];
    edges: Edge[];
    draft: JoinDraft;
    setDraft: (draft: JoinDraft) => void;
    onConnect: (connection: Connection, type: JoinType) => void;
    removeJoin: (id: string) => void;
}

export function QueryTables({
    nodes,
    edges,
    draft,
    setDraft,
    onConnect,
    removeJoin,
}: QueryTablesProps) {
    const {t} = useTranslation();
    const aliases = collectTableAliases(nodes);
    // Keep the actual handle separate: identifiers can themselves contain dots.
    const columns = nodes.flatMap(({id, data}) =>
        data.columns.map(({name}) => ({
            id,
            name,
            value: `${aliases[id]}.${name}`,
        })),
    );
    const source = columns.find(
        (col) => col.id === draft.source?.id && col.name === draft.source.name,
    );
    const targets = columns.filter((col) => col.id !== source?.id);
    const target = targets.find(
        (col) => col.id === draft.target?.id && col.name === draft.target.name,
    );
    const type = draft.type ?? 'INNER';
    return (
        <>
            {nodes.map(({id, data}) => (
                <details key={id} className="text-sm text-primary [overflow-wrap:anywhere]">
                    <summary className="cursor-pointer py-2 pointer-coarse:min-h-touch focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus">
                        {aliases[id]} · {data.label}
                    </summary>
                    {data.columns.map(({name}) => (
                        <label
                            key={name}
                            className="flex items-center gap-2 px-2 py-1 pointer-coarse:min-h-touch cursor-pointer text-secondary"
                        >
                            <input
                                type="checkbox"
                                checked={!!data.selectedColumns[name]}
                                onChange={(e) => data.onColumnCheck(name, e.target.checked)}
                            />
                            {aliases[id]}.{name}
                        </label>
                    ))}
                    <button
                        type="button"
                        onClick={data.onDelete}
                        className="text-accent-error px-2 py-1"
                    >
                        {t('common.delete')} · {data.label}
                    </button>
                </details>
            ))}
            {nodes.length > 1 && (
                <div className="space-y-2 text-sm text-primary">
                    <h4 className="font-semibold">JOIN</h4>
                    {edges.map((edge) => (
                        <div
                            key={edge.id}
                            className="flex items-center justify-between gap-2 [overflow-wrap:anywhere]"
                        >
                            <span>
                                {String(edge.data?.joinType ?? 'INNER')} · {aliases[edge.source]}.
                                {edge.sourceHandle} = {aliases[edge.target]}.{edge.targetHandle}
                            </span>
                            <button
                                type="button"
                                aria-label={t('queryBuilder.removeJoin')}
                                onClick={() => removeJoin(edge.id)}
                                className="p-2 text-accent-error"
                            >
                                <X size={16} />
                            </button>
                        </div>
                    ))}
                    <Select
                        variant="surface"
                        value={source?.value ?? null}
                        ariaLabel={t('tableRowTransfer.sourceColumn')}
                        placeholder={t('tableRowTransfer.sourceColumn')}
                        options={columns.map((col) => col.value)}
                        onChange={(value) =>
                            setDraft({source: columns.find((col) => col.value === value), type})
                        }
                    />
                    <Select
                        variant="surface"
                        value={target?.value ?? null}
                        ariaLabel={t('tableRowTransfer.targetColumn')}
                        placeholder={t('tableRowTransfer.targetColumn')}
                        options={targets.map((col) => col.value)}
                        disabled={!source}
                        onChange={(value) =>
                            setDraft({...draft, target: targets.find((col) => col.value === value)})
                        }
                    />
                    <Select
                        variant="surface"
                        ariaLabel={t('queryBuilder.joinType')}
                        value={type}
                        options={JOIN_TYPES}
                        onChange={(value) => setDraft({...draft, type: value as JoinType})}
                    />
                    <button
                        type="button"
                        className="w-full py-2 bg-accent-primary text-inverse rounded disabled:opacity-50"
                        disabled={
                            !source ||
                            !target ||
                            edges.some(
                                (edge) =>
                                    (edge.source === source.id && edge.target === target.id) ||
                                    (edge.target === source.id && edge.source === target.id),
                            )
                        }
                        onClick={() => {
                            if (!source || !target) return;
                            onConnect(
                                {
                                    source: source.id,
                                    target: target.id,
                                    sourceHandle: source.name,
                                    targetHandle: target.name,
                                },
                                type,
                            );
                            setDraft({});
                        }}
                    >
                        {t('queryBuilder.addJoin')}
                    </button>
                </div>
            )}
        </>
    );
}
