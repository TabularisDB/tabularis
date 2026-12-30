import {useCallback, useEffect, useMemo, useState} from 'react';
import {useTranslation} from 'react-i18next';
import {ChevronDown, ChevronUp, Equal, FileCode, Info, TriangleAlert} from 'lucide-react';
import clsx from 'clsx';
import type {DiffKind} from '@/api/contract';
import {InlineBanner} from '@/components/ui/InlineBanner';
import {useCompareRows} from '@/hooks/useCompareRows';
import {useKeybindings} from '@/hooks/useKeybindings';
import {useMaskedColumns} from '@/hooks/useMaskedColumns';
import {MASKED_PLACEHOLDER} from '@/utils/columnMasking';
import {
    columnOrder,
    columnWidths,
    DIFF_KINDS,
    differenceCount,
    isRowSelected,
    rowKey,
    selectionState,
    selectKinds,
    stepRow,
    toggleRow,
    type CompareSide,
} from '@/utils/dataCompare';
import {updateCompareSession, type CompareSession} from '@/utils/dataCompareStore';
import {formatDuration} from '@/utils/formatTime';
import {CompareGrid} from './CompareGrid';
import {CompareRowDetail} from './CompareRowDetail';
import {CompareScriptModal} from './CompareScriptModal';
import {BUTTON, CHECKBOX, ICON_BUTTON, KIND_STYLE, PRIMARY_BUTTON} from './compareStyles';

interface CompareResultsProps {
    tabId: string;
    session: CompareSession;
    result: NonNullable<CompareSession['result']>;
    /** Connection and table of each side. */
    titles: Record<CompareSide, string>;
    /** What the comparison itself warned about, translated. */
    warnings: string[];
    /** The setup has moved on, so a script from this result would surprise. */
    scriptBlocked: boolean;
    nullLabel: string;
    /** Whether this tab answers the shortcuts. */
    ownsShortcuts: boolean;
    manualCommit: boolean;
    onOpenScript: (sql: string, manualCommit: boolean) => Promise<void>;
}

/** A finished comparison: what differs, where, and the script made from it. */
export function CompareResults({
    tabId,
    session,
    result: {value: result, config},
    titles,
    warnings,
    scriptBlocked,
    nullLabel,
    ownsShortcuts,
    manualCommit,
    onOpenScript,
}: CompareResultsProps) {
    const {t} = useTranslation();
    const {matchesShortcut} = useKeybindings();
    const {kinds, selection} = session;
    const {reference: compare, columns, counts} = result;
    const [current, setCurrent] = useState<number | null>(null);
    const [detailOpen, setDetailOpen] = useState(false);
    const [onlyChanged, setOnlyChanged] = useState(false);
    const [scriptOpen, setScriptOpen] = useState(false);
    const [revealed, setRevealed] = useState<ReadonlySet<number>>(new Set());

    const {total, firstPage, error, retry, rowAt, ensureRows} = useCompareRows(compare, kinds);
    const unchanged = useMemo(
        () =>
            new Set(
                columns
                    .map((_, index) => index)
                    .filter((index) => !columns[index].isKey && !result.changed[index]),
            ),
        [columns, result.changed],
    );
    // Sensitive on either side means sensitive here: both show the same value.
    const sourceNames = useMemo(() => columns.map((column) => column.sourceName), [columns]);
    const targetNames = useMemo(() => columns.map((column) => column.targetName), [columns]);
    const {source, target} = config;
    const maskedSource = useMaskedColumns(sourceNames, source.table, source.connectionId);
    const maskedTarget = useMaskedColumns(targetNames, target.table, target.connectionId);
    const masked = useMemo(
        () => new Set([...maskedSource, ...maskedTarget]),
        [maskedSource, maskedTarget],
    );
    const hidden = useMemo(
        () => new Set([...masked].filter((index) => !revealed.has(index))),
        [masked, revealed],
    );
    const canHide = counts.update > 0 && unchanged.size > 0;
    const order = useMemo(
        () => columnOrder(columns, canHide && onlyChanged ? unchanged : undefined),
        [canHide, columns, onlyChanged, unchanged],
    );
    const widths = useMemo(
        () => columnWidths(columns, firstPage ?? [], hidden),
        [columns, firstPage, hidden],
    );
    const shown = total ?? 0;
    const differences = differenceCount(counts);
    const canScript =
        differences > 0 &&
        (result.script === 'available' || result.script === 'readOnlyConnection');

    const step = useCallback(
        (by: 1 | -1) => setCurrent((index) => stepRow(index, by, shown)),
        [shown],
    );

    useEffect(() => {
        if (!ownsShortcuts || scriptOpen) return;
        const onKeyDown = (event: KeyboardEvent) => {
            const by = matchesShortcut(event, 'next_difference')
                ? 1
                : matchesShortcut(event, 'previous_difference')
                  ? -1
                  : null;
            if (by === null || document.querySelector('[aria-modal="true"]')) return;
            event.preventDefault();
            // The text comparison in the detail has the same keys for itself.
            event.stopPropagation();
            step(by);
        };
        window.addEventListener('keydown', onKeyDown, true);
        return () => window.removeEventListener('keydown', onKeyDown, true);
    }, [matchesShortcut, ownsShortcuts, scriptOpen, step]);

    const toggleKind = (kind: DiffKind) => {
        const next = DIFF_KINDS.filter((k) =>
            k === kind ? !kinds.includes(k) : kinds.includes(k),
        );
        updateCompareSession(tabId, {kinds: next});
        setCurrent(null);
    };
    const visibleState = selectionState(selection, kinds, counts);
    const row = current === null ? undefined : rowAt(current);
    const keyHidden = columns.some((column, index) => column.isKey && hidden.has(index));
    const notices = [
        ...warnings,
        ...(counts.nullKeys > 0
            ? [t('dataCompare.nullKeys', {rows: counts.nullKeys.toLocaleString()})]
            : []),
        ...(counts.duplicateKeys > 0
            ? [
                  t('dataCompare.duplicateKeys', {
                      rows: counts.duplicateKeys.toLocaleString(),
                      key: keyHidden
                          ? MASKED_PLACEHOLDER
                          : (result.duplicateSample?.join(', ') ?? ''),
                  }),
              ]
            : []),
        ...(counts.outsideFilter > 0
            ? [t('dataCompare.outsideFilter', {rows: counts.outsideFilter.toLocaleString()})]
            : []),
        ...(counts.skipped > 0
            ? [t('dataCompare.skipped', {rows: counts.skipped.toLocaleString()})]
            : []),
        ...(result.kept < differences
            ? [
                  t('dataCompare.kept', {
                      kept: result.kept.toLocaleString(),
                      total: differences.toLocaleString(),
                  }),
              ]
            : []),
    ];

    return (
        <div className="flex min-h-72 flex-1 flex-col gap-2">
            <div className="flex flex-wrap items-center gap-2">
                <div
                    role="group"
                    aria-label={t('dataCompare.filterKinds')}
                    className="flex flex-wrap items-center gap-2"
                >
                    {DIFF_KINDS.map((kind) => {
                        const pressed = kinds.includes(kind);
                        const style = KIND_STYLE[kind];
                        return (
                            <button
                                key={kind}
                                type="button"
                                aria-pressed={pressed}
                                onClick={() => toggleKind(kind)}
                                className={clsx(
                                    'inline-flex items-center gap-1.5 rounded border px-2.5 py-1 text-xs transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus',
                                    pressed
                                        ? `${style.pressed} text-primary`
                                        : 'border-default text-muted hover:text-primary',
                                )}
                            >
                                <span aria-hidden="true" className={clsx('font-bold', style.text)}>
                                    {style.sign}
                                </span>
                                {t(`dataCompare.kind.${kind}`)}
                                <span className="font-mono font-semibold">
                                    {counts[kind].toLocaleString()}
                                </span>
                            </button>
                        );
                    })}
                </div>
                <span className="inline-flex items-center gap-1.5 px-1 text-xs text-muted">
                    <Equal size={12} aria-hidden="true" />
                    {t('dataCompare.identical')}
                    <span className="font-mono">{counts.identical.toLocaleString()}</span>
                </span>
                {canHide && (
                    <label className="flex items-center gap-1.5 text-xs text-secondary">
                        <input
                            type="checkbox"
                            className={CHECKBOX}
                            checked={onlyChanged}
                            onChange={(event) => setOnlyChanged(event.target.checked)}
                        />
                        {t('dataCompare.onlyChangedColumns')}
                    </label>
                )}
                <div className="ml-auto flex items-center gap-1">
                    {shown > 0 && (
                        <>
                            <span className="font-mono text-xs text-muted">
                                {current === null ? '–' : (current + 1).toLocaleString()} /{' '}
                                {shown.toLocaleString()}
                            </span>
                            <button
                                type="button"
                                className={ICON_BUTTON}
                                disabled={current === 0}
                                onClick={() => step(-1)}
                                aria-label={t('dataCompare.previous')}
                                title={t('dataCompare.previous')}
                            >
                                <ChevronUp size={15} />
                            </button>
                            <button
                                type="button"
                                className={ICON_BUTTON}
                                disabled={current === shown - 1}
                                onClick={() => step(1)}
                                aria-label={t('dataCompare.next')}
                                title={t('dataCompare.next')}
                            >
                                <ChevronDown size={15} />
                            </button>
                        </>
                    )}
                    {canScript && (
                        <button
                            type="button"
                            className={clsx(PRIMARY_BUTTON, 'ml-2')}
                            disabled={scriptBlocked}
                            onClick={() => setScriptOpen(true)}
                        >
                            <FileCode size={15} />
                            {t('dataCompare.script.create')}
                        </button>
                    )}
                </div>
            </div>
            {notices.length > 0 && (
                <InlineBanner tone="amber" icon={<TriangleAlert size={14} />}>
                    {notices.map((notice) => (
                        <p key={notice}>{notice}</p>
                    ))}
                </InlineBanner>
            )}
            {differences > 0 &&
                result.script !== 'available' &&
                result.script !== 'readOnlyConnection' && (
                    <InlineBanner tone="neutral" icon={<Info size={14} />}>
                        {t(`dataCompare.noScript.${result.script}`)}
                    </InlineBanner>
                )}
            {error && (
                <InlineBanner tone="red" role="alert" icon={<TriangleAlert size={14} />}>
                    <span className="flex flex-wrap items-center gap-3">
                        {error}
                        <button type="button" className={BUTTON} onClick={retry}>
                            {t('dataCompare.retry')}
                        </button>
                    </span>
                </InlineBanner>
            )}
            {differences === 0 || total === 0 ? (
                <p className="flex flex-1 items-center justify-center rounded-lg border border-default bg-base text-sm text-muted">
                    {differences === 0
                        ? t('dataCompare.noDifferences', {rows: counts.identical.toLocaleString()})
                        : t('dataCompare.noRowsOfKinds')}
                </p>
            ) : (
                <CompareGrid
                    columns={columns}
                    order={order}
                    widths={widths}
                    total={shown}
                    rowAt={rowAt}
                    ensureRows={ensureRows}
                    titles={titles}
                    nullLabel={nullLabel}
                    masked={masked}
                    hidden={hidden}
                    onToggleHidden={(index) =>
                        setRevealed((before) => {
                            const next = new Set(before);
                            if (!next.delete(index)) next.add(index);
                            return next;
                        })
                    }
                    current={current}
                    onCurrent={setCurrent}
                    onOpen={(index) => {
                        setCurrent(index);
                        setDetailOpen(true);
                    }}
                    script={
                        canScript
                            ? {
                                  all: (
                                      <input
                                          type="checkbox"
                                          className={CHECKBOX}
                                          aria-label={t('dataCompare.includeAll')}
                                          title={t('dataCompare.includeAll')}
                                          checked={visibleState === 'all'}
                                          ref={(box) => {
                                              if (box) box.indeterminate = visibleState === 'some';
                                          }}
                                          onChange={() =>
                                              updateCompareSession(tabId, {
                                                  selection: selectKinds(
                                                      selection,
                                                      kinds,
                                                      visibleState !== 'all',
                                                  ),
                                              })
                                          }
                                      />
                                  ),
                                  isSelected: ({kind, id}) => isRowSelected(selection, kind, id),
                                  toggle: ({kind, id}) =>
                                      updateCompareSession(tabId, {
                                          selection: toggleRow(selection, kind, id),
                                      }),
                                  label: (item) =>
                                      t('dataCompare.includeRow', {
                                          key: rowKey(columns, item, hidden),
                                      }),
                              }
                            : undefined
                    }
                />
            )}
            {detailOpen && row && (
                <CompareRowDetail
                    compare={compare}
                    columns={columns}
                    order={columnOrder(columns)}
                    row={row}
                    hidden={hidden}
                    nullLabel={nullLabel}
                    hasPrevious={current !== null && current > 0}
                    hasNext={current !== null && current < shown - 1}
                    onStep={step}
                    onClose={() => setDetailOpen(false)}
                />
            )}
            <p className="shrink-0 text-xs text-muted">
                {t('dataCompare.footer', {
                    source: counts.sourceRows.toLocaleString(),
                    target: counts.targetRows.toLocaleString(),
                    duration: formatDuration(result.durationMs),
                    time: new Date(result.finishedAt).toLocaleString(),
                })}
            </p>
            {canScript && (
                <CompareScriptModal
                    isOpen={scriptOpen}
                    onClose={() => setScriptOpen(false)}
                    compare={compare}
                    result={result}
                    selection={selection}
                    onSelection={(next) => updateCompareSession(tabId, {selection: next})}
                    target={titles.target}
                    fileName={`${config.target.table}-changes.sql`}
                    manualCommit={manualCommit}
                    onOpenInEditor={async (sql, manual) => {
                        await onOpenScript(sql, manual);
                        setScriptOpen(false);
                    }}
                />
            )}
        </div>
    );
}
