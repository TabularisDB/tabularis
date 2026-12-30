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
import {
    asExtendedScalar,
    formatExtendedScalar,
    type ExtendedScalarKind,
} from '@/utils/extendedJson';
import {MASKED_PLACEHOLDER} from '@/utils/columnMasking';
import {useFieldMasking, type IsFieldMasked} from '@/hooks/useFieldMasking';

interface DocumentViewProps {
    columns: readonly string[];
    rows: readonly (readonly unknown[])[];
    /** Table and connection the rows come from, for the per-connection masking overrides. */
    tableName?: string | null;
    connectionId?: string | null;
}

interface FieldProps {
    name: string;
    /** Dotted path in the document, without array indexes (`contacts.email`). */
    path: string;
    value: unknown;
    isMasked: IsFieldMasked;
}

const PLAIN_CLASS = {
    string: 'text-accent-success',
    number: 'text-accent-warning',
    boolean: 'text-accent-secondary',
    null: 'text-muted italic',
} as const;

const EXTENDED_CLASS: Record<ExtendedScalarKind, string> = {
    objectId: 'text-primary',
    uuid: 'text-primary',
    binary: 'text-secondary',
    date: 'text-accent',
    decimal: 'text-accent-warning',
    long: 'text-accent-warning',
    double: 'text-accent-warning',
    timestamp: 'text-accent',
    regex: 'text-accent-secondary',
    minKey: 'text-secondary',
    maxKey: 'text-secondary',
};

function ScalarValue({value}: {value: unknown}) {
    const extended = asExtendedScalar(value);
    if (extended) {
        return (
            <span className={clsx(EXTENDED_CLASS[extended.kind], 'break-all')}>
                {formatExtendedScalar(extended)}
            </span>
        );
    }
    const kind = documentValueKind(value);
    if (kind === 'string') {
        const {text, truncated} = previewString(value as string);
        return (
            <span
                className={clsx(PLAIN_CLASS.string, 'break-all')}
                title={truncated ? (value as string) : undefined}
            >
                {`"${text}"`}
            </span>
        );
    }
    if (kind === 'null') return <span className={PLAIN_CLASS.null}>null</span>;
    if (kind === 'number' || kind === 'boolean') {
        return <span className={PLAIN_CLASS[kind]}>{String(value)}</span>;
    }
    return null;
}

function nestedLabel(value: Record<string, unknown> | unknown[], emptyLabel: string): string {
    if (!Array.isArray(value)) return 'Object';
    return value.length === 0 ? `Array (${emptyLabel})` : `Array (${value.length})`;
}

const ROW_CLASS =
    'group flex items-baseline gap-1 rounded-sm px-0.5 leading-[18px] hover:bg-surface-hover';

function FieldName({name}: {name: string}) {
    return (
        <>
            <span className="font-medium text-primary">{name}</span>
            <span className="-ml-1 text-muted">:</span>
        </>
    );
}

/** One `name: value` line. Objects and arrays fold; their children render only once opened. */
function Field({name, path, value, isMasked}: FieldProps) {
    const {t} = useTranslation();
    const [open, setOpen] = useState(false);

    // The value of a masked field never reaches the page, not even to be opened or in a tooltip.
    if (isMasked(name, path)) {
        return (
            <div className={ROW_CLASS}>
                <span className="w-3 shrink-0" aria-hidden="true" />
                <FieldName name={name} />
                <span className="select-none tracking-widest text-muted">{MASKED_PLACEHOLDER}</span>
            </div>
        );
    }

    if (!isNestedValue(value) || asExtendedScalar(value)) {
        return (
            <div className={ROW_CLASS}>
                <span className="w-3 shrink-0" aria-hidden="true" />
                <FieldName name={name} />
                <ScalarValue value={value} />
            </div>
        );
    }

    const label = open ? t('documentView.collapse', {name}) : t('documentView.expand', {name});
    return (
        <div>
            <div className={ROW_CLASS}>
                <button
                    type="button"
                    aria-expanded={open}
                    aria-label={label}
                    title={label}
                    onClick={() => setOpen((current) => !current)}
                    className="flex w-3 shrink-0 select-none items-center justify-center self-center rounded-sm text-muted hover:text-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus"
                >
                    <ChevronRight
                        size={11}
                        aria-hidden="true"
                        className={clsx('transition-transform', open && 'rotate-90')}
                    />
                </button>
                <FieldName name={name} />
                <span className="text-secondary">
                    {nestedLabel(value, t('documentView.empty'))}
                </span>
            </div>
            {open && (
                <div className="ml-[9px] border-l border-default pl-2">
                    {nestedEntries(value).map(([childName, childValue]) => (
                        <Field
                            key={childName}
                            name={childName}
                            path={Array.isArray(value) ? path : `${path}.${childName}`}
                            value={childValue}
                            isMasked={isMasked}
                        />
                    ))}
                </div>
            )}
        </div>
    );
}

interface DocumentCardProps {
    columns: readonly string[];
    row: readonly unknown[];
    isMasked: IsFieldMasked;
}

const DocumentCard = memo(function DocumentCard({columns, row, isMasked}: DocumentCardProps) {
    return (
        <div role="listitem" className="rounded-md border border-default bg-elevated px-2.5 py-2">
            {rowToDocument(columns, row).map(([name, value]) => (
                <Field key={name} name={name} path={name} value={value} isMasked={isMasked} />
            ))}
        </div>
    );
});

/**
 * Read-only document list for document databases: each row is one document,
 * fields on their own lines, objects and arrays folded until opened. Masked fields stay masked;
 * revealing them is up to the grid.
 */
export function DocumentView({columns, rows, tableName, connectionId}: DocumentViewProps) {
    const {t} = useTranslation();
    const isMasked = useFieldMasking(tableName, connectionId);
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
            className="h-full select-text space-y-1.5 overflow-auto bg-base p-2 font-mono text-[12px]"
        >
            {shown.map((row, index) => (
                <DocumentCard key={index} columns={columns} row={row} isMasked={isMasked} />
            ))}
            {hidden > 0 && (
                <button
                    type="button"
                    onClick={() => setLimit((current) => current + DOCUMENT_RENDER_LIMIT)}
                    className="w-full rounded border border-default px-3 py-2 font-sans text-xs text-secondary hover:bg-surface-hover hover:text-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus"
                >
                    {t('documentView.showMore', {count: hidden})}
                </button>
            )}
        </div>
    );
}
