import {memo, useState} from 'react';
import {useTranslation} from 'react-i18next';
import clsx from 'clsx';
import {ChevronRight} from 'lucide-react';
import {
    DOCUMENT_RENDER_LIMIT,
    documentValueKind,
    isNestedValue,
    nestedEntries,
    previewString,
    rowToDocument,
} from '@/utils/documentView';

const INDENT_PX = 16;

interface DocumentViewProps {
    columns: readonly string[];
    rows: readonly (readonly unknown[])[];
}

interface FieldProps {
    name: string;
    value: unknown;
    depth: number;
}

const SCALAR_CLASS = {
    string: 'text-accent-success',
    number: 'text-accent-warning',
    boolean: 'text-accent-secondary',
    null: 'text-muted italic',
} as const;

function ScalarValue({value}: {value: unknown}) {
    const kind = documentValueKind(value);
    if (kind === 'string') {
        const {text, truncated} = previewString(value as string);
        return (
            <span
                className={clsx(SCALAR_CLASS.string, 'break-all')}
                title={truncated ? (value as string) : undefined}
            >
                {`"${text}"`}
            </span>
        );
    }
    if (kind === 'null') return <span className={SCALAR_CLASS.null}>null</span>;
    if (kind === 'number' || kind === 'boolean') {
        return <span className={SCALAR_CLASS[kind]}>{String(value)}</span>;
    }
    return null;
}

function nestedLabel(value: Record<string, unknown> | unknown[], emptyLabel: string): string {
    if (!Array.isArray(value)) return 'Object';
    return value.length === 0 ? `Array (${emptyLabel})` : `Array (${value.length})`;
}

/** One `name: value` line. Objects and arrays fold; their children render only once opened. */
function Field({name, value, depth}: FieldProps) {
    const {t} = useTranslation();
    const [open, setOpen] = useState(false);
    const padding = {paddingLeft: depth * INDENT_PX};

    if (!isNestedValue(value)) {
        return (
            <div className="flex items-baseline gap-1 leading-6" style={padding}>
                <span className="w-4 shrink-0" aria-hidden="true" />
                <span className="font-semibold text-primary">{name}</span>
                <span className="text-secondary">:</span>
                <ScalarValue value={value} />
            </div>
        );
    }

    const children = open ? nestedEntries(value) : [];
    const label = open ? t('documentView.collapse', {name}) : t('documentView.expand', {name});
    return (
        <>
            <div className="flex items-baseline gap-1 leading-6" style={padding}>
                <button
                    type="button"
                    aria-expanded={open}
                    aria-label={label}
                    title={label}
                    onClick={() => setOpen((current) => !current)}
                    className="flex w-4 shrink-0 items-center justify-center self-center rounded text-secondary hover:text-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus"
                >
                    <ChevronRight
                        size={12}
                        aria-hidden="true"
                        className={clsx('transition-transform', open && 'rotate-90')}
                    />
                </button>
                <span className="font-semibold text-primary">{name}</span>
                <span className="text-secondary">:</span>
                <span className="text-secondary">
                    {nestedLabel(value, t('documentView.empty'))}
                </span>
            </div>
            {children.map(([childName, childValue]) => (
                <Field key={childName} name={childName} value={childValue} depth={depth + 1} />
            ))}
        </>
    );
}

interface DocumentCardProps {
    columns: readonly string[];
    row: readonly unknown[];
}

const DocumentCard = memo(function DocumentCard({columns, row}: DocumentCardProps) {
    return (
        <div
            role="listitem"
            className="rounded border border-default bg-surface-secondary px-4 py-3"
        >
            {rowToDocument(columns, row).map(([name, value]) => (
                <Field key={name} name={name} value={value} depth={0} />
            ))}
        </div>
    );
});

/**
 * Read-only document list for document databases: each row is one document,
 * fields on their own lines, objects and arrays folded until opened.
 */
export function DocumentView({columns, rows}: DocumentViewProps) {
    const {t} = useTranslation();
    const [limit, setLimit] = useState(DOCUMENT_RENDER_LIMIT);
    const shown = rows.slice(0, limit);
    const hidden = rows.length - shown.length;

    if (rows.length === 0) {
        return <div className="p-4 text-sm text-muted">{t('documentView.noDocuments')}</div>;
    }

    return (
        <div
            role="list"
            aria-label={t('documentView.label')}
            className="h-full space-y-3 overflow-auto p-3 font-mono text-[13px]"
        >
            {shown.map((row, index) => (
                <DocumentCard key={index} columns={columns} row={row} />
            ))}
            {hidden > 0 && (
                <button
                    type="button"
                    onClick={() => setLimit((current) => current + DOCUMENT_RENDER_LIMIT)}
                    className="w-full rounded border border-strong px-3 py-2 font-sans text-xs text-secondary hover:bg-surface-tertiary hover:text-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus"
                >
                    {t('documentView.showMore', {count: hidden})}
                </button>
            )}
        </div>
    );
}
