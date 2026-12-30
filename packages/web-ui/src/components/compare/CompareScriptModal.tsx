import {useCallback, useEffect, useId, useRef, useState} from 'react';
import {useTranslation} from 'react-i18next';
import {Copy, Check, FileCode, FileDown, Info, Loader2, TriangleAlert, X} from 'lucide-react';
import type {
    CompareScript,
    CompareSelection,
    DataCompareRef,
    DataCompareResult,
    DiffKind,
} from '@/api/contract';
import {InlineBanner} from '@/components/ui/InlineBanner';
import {Modal} from '@/components/ui/Modal';
import {SqlPreview} from '@/components/ui/SqlPreview';
import {useCopyFeedback} from '@/hooks/useCopyFeedback';
import {useDialogFocus} from '@/hooks/useDialogFocus';
import {usePlatformCapabilities} from '@/hooks/usePlatformCapabilities';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import {differenceCount, selectKinds, selectionState} from '@/utils/dataCompare';
import {toErrorMessage} from '@/utils/errors';
import {downloadTextFile} from '@/utils/fileDownloads';
import {BUTTON, CHECKBOX, ICON_BUTTON, PRIMARY_BUTTON} from './compareStyles';

const PREVIEW_BYTES = 64 * 1024;
/** A larger script makes the SQL editor slow; it can still be saved. */
const MAX_EDITOR_BYTES = 4 * 1024 * 1024;
/** Deletes run first, so they are listed first. */
const SCRIPT_KINDS: readonly DiffKind[] = ['delete', 'update', 'insert'];
const COUNT_OF: Record<DiffKind, 'deletes' | 'updates' | 'inserts'> = {
    delete: 'deletes',
    update: 'updates',
    insert: 'inserts',
};

interface CompareScriptModalProps {
    isOpen: boolean;
    onClose: () => void;
    compare: DataCompareRef;
    result: DataCompareResult;
    selection: CompareSelection;
    onSelection: (selection: CompareSelection) => void;
    /** Connection and table the script changes. */
    target: string;
    fileName: string;
    /** Whether a console on the target can leave the commit to the user. */
    manualCommit: boolean;
    onOpenInEditor: (sql: string, manualCommit: boolean) => Promise<void>;
}

/** Picks what goes into the script and shows it. It never runs it. */
export function CompareScriptModal({
    isOpen,
    onClose,
    compare,
    result,
    selection,
    onSelection,
    target,
    fileName,
    manualCommit,
    onOpenInEditor,
}: CompareScriptModalProps) {
    const {t} = useTranslation();
    const client = useTabularisClient();
    const platform = usePlatformCapabilities();
    const {copied, copy} = useCopyFeedback();
    const titleId = useId();
    const dialogRef = useRef<HTMLDivElement>(null);
    const closeRef = useRef<HTMLButtonElement>(null);
    const pickInitialFocus = useCallback(() => closeRef.current, []);
    useDialogFocus(isOpen, dialogRef, pickInitialFocus);
    const [transaction, setTransaction] = useState(true);
    const [preview, setPreview] = useState<{key: string; script: CompareScript} | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const key = JSON.stringify({compare, selection, transaction});

    const build = useCallback(
        (change?: {maxBytes?: number; transaction?: boolean}) =>
            client.call('build_data_compare_script', {
                request: {
                    ...(JSON.parse(key) as {
                        compare: DataCompareRef;
                        selection: CompareSelection;
                        transaction: boolean;
                    }),
                    ...change,
                },
            }),
        [client, key],
    );

    useEffect(() => {
        if (!isOpen) return;
        let stale = false;
        build({maxBytes: PREVIEW_BYTES}).then(
            (script) => {
                if (stale) return;
                setPreview({key, script});
                setError(null);
            },
            (failure: unknown) => {
                if (!stale) setError(toErrorMessage(failure));
            },
        );
        return () => {
            stale = true;
        };
    }, [build, isOpen, key]);

    if (!isOpen) return null;

    const script = preview?.key === key ? preview.script : null;
    const shown = script ?? preview?.script;
    const isEmpty = script !== null && script.totalBytes === 0;
    const tooLarge = !!script && script.totalBytes > MAX_EDITOR_BYTES;
    const unavailable = !script || isEmpty || busy;

    const attempt = async (action: () => Promise<unknown>) => {
        setBusy(true);
        setError(null);
        try {
            await action();
        } catch (failure) {
            setError(toErrorMessage(failure));
        } finally {
            setBusy(false);
        }
    };

    const withScript = (action: (sql: string) => Promise<unknown>) =>
        attempt(async () => {
            if (script) await action(script.cut ? (await build()).sql : script.sql);
        });

    // Some drivers run on after a failed statement and would reach the COMMIT.
    // In manual commit the tab holds the transaction, and the user ends it.
    const open = () =>
        transaction && manualCommit
            ? attempt(async () => onOpenInEditor((await build({transaction: false})).sql, true))
            : withScript((sql) => onOpenInEditor(sql, false));

    return (
        <Modal isOpen={isOpen} onClose={onClose}>
            <div
                ref={dialogRef}
                role="dialog"
                aria-modal="true"
                aria-labelledby={titleId}
                className="flex max-h-[90vh] w-[860px] max-w-[95vw] flex-col overflow-hidden rounded-xl border border-strong bg-elevated shadow-2xl"
            >
                <div className="flex items-start justify-between gap-3 border-b border-default bg-base p-4">
                    <div className="min-w-0">
                        <h2 id={titleId} className="text-lg font-semibold text-primary">
                            {t('dataCompare.script.title')}
                        </h2>
                        <p className="break-words text-xs text-secondary">
                            {t('dataCompare.script.subtitle', {target})}
                        </p>
                    </div>
                    <button
                        ref={closeRef}
                        type="button"
                        onClick={onClose}
                        aria-label={t('common.close')}
                        className={ICON_BUTTON}
                    >
                        <X size={18} />
                    </button>
                </div>
                <div className="flex min-h-0 flex-col gap-3 overflow-y-auto p-4">
                    <fieldset className="flex flex-wrap items-center gap-x-5 gap-y-2 text-sm text-primary">
                        <legend className="sr-only">{t('dataCompare.script.contents')}</legend>
                        {SCRIPT_KINDS.map((kind) => {
                            const state = selectionState(selection, [kind], result.counts);
                            return (
                                <label key={kind} className="flex items-center gap-2">
                                    <input
                                        type="checkbox"
                                        className={CHECKBOX}
                                        checked={state === 'all'}
                                        ref={(box) => {
                                            if (box) box.indeterminate = state === 'some';
                                        }}
                                        disabled={result.counts[kind] === 0}
                                        onChange={() =>
                                            onSelection(
                                                selectKinds(selection, [kind], state !== 'all'),
                                            )
                                        }
                                    />
                                    {t(`dataCompare.script.${kind}`)}
                                    <span className="font-mono text-xs text-muted">
                                        {(shown?.[COUNT_OF[kind]] ?? 0).toLocaleString()}
                                    </span>
                                </label>
                            );
                        })}
                        <label className="ml-auto flex items-center gap-2">
                            <input
                                type="checkbox"
                                className={CHECKBOX}
                                checked={transaction}
                                onChange={(event) => setTransaction(event.target.checked)}
                            />
                            {t('dataCompare.script.transaction')}
                        </label>
                    </fieldset>
                    {(script?.deletes ?? 0) > 0 && (
                        <InlineBanner tone="amber" icon={<TriangleAlert size={14} />}>
                            {t('dataCompare.script.deleteWarning', {
                                rows: script?.deletes.toLocaleString(),
                            })}
                        </InlineBanner>
                    )}
                    {result.script === 'readOnlyConnection' && (
                        <InlineBanner tone="neutral" icon={<Info size={14} />}>
                            {t('dataCompare.script.readOnlyConnection')}
                        </InlineBanner>
                    )}
                    {(script?.leftOut ?? 0) > 0 && (
                        <InlineBanner tone="amber" icon={<TriangleAlert size={14} />}>
                            {t('dataCompare.script.leftOut', {
                                rows: script?.leftOut.toLocaleString(),
                            })}
                        </InlineBanner>
                    )}
                    {result.kept < differenceCount(result.counts) && (
                        <InlineBanner tone="amber" icon={<TriangleAlert size={14} />}>
                            {t('dataCompare.kept', {
                                kept: result.kept.toLocaleString(),
                                total: differenceCount(result.counts).toLocaleString(),
                            })}
                        </InlineBanner>
                    )}
                    {error && (
                        <div role="alert">
                            <InlineBanner tone="red" icon={<TriangleAlert size={14} />}>
                                {error}
                            </InlineBanner>
                        </div>
                    )}
                    {isEmpty ? (
                        <p className="py-16 text-center text-sm text-muted">
                            {t('dataCompare.script.empty')}
                        </p>
                    ) : (
                        <SqlPreview sql={shown?.sql ?? ''} height="360px" showLineNumbers />
                    )}
                    {transaction && !isEmpty && !tooLarge && result.script === 'available' && (
                        <p className="text-xs text-secondary">
                            {manualCommit
                                ? t('dataCompare.script.manualCommit')
                                : t('dataCompare.script.noManualCommit')}
                        </p>
                    )}
                    {script?.cut && (
                        <p className="text-xs text-muted">
                            {t('dataCompare.script.previewCut', {
                                size: (script.totalBytes / (1024 * 1024)).toFixed(1),
                            })}{' '}
                            {tooLarge && t('dataCompare.script.tooLarge')}
                        </p>
                    )}
                </div>
                <div className="flex flex-wrap items-center justify-end gap-2 border-t border-default bg-base/50 p-4">
                    {(busy || (!script && !error)) && (
                        <Loader2
                            size={16}
                            className="mr-auto animate-spin text-muted"
                            aria-label={t('dataCompare.script.building')}
                        />
                    )}
                    <button
                        type="button"
                        className={BUTTON}
                        disabled={unavailable || tooLarge}
                        onClick={() =>
                            void withScript(async (sql) => {
                                if (!(await copy(sql))) {
                                    throw new Error(t('objectDetails.copyFailed'));
                                }
                            })
                        }
                    >
                        {copied ? <Check size={14} /> : <Copy size={14} />}
                        {copied ? t('dataCompare.script.copied') : t('dataCompare.script.copy')}
                    </button>
                    <button
                        type="button"
                        className={BUTTON}
                        disabled={unavailable}
                        onClick={() =>
                            void withScript((sql) =>
                                downloadTextFile(platform, {
                                    fileName,
                                    contents: sql,
                                    mimeType: 'application/sql',
                                    filters: [{name: 'SQL', extensions: ['sql']}],
                                }),
                            )
                        }
                    >
                        <FileDown size={14} />
                        {t('dataCompare.script.save')}
                    </button>
                    <button
                        type="button"
                        className={PRIMARY_BUTTON}
                        disabled={unavailable || tooLarge}
                        onClick={() => void open()}
                    >
                        <FileCode size={14} />
                        {t('dataCompare.script.open')}
                    </button>
                </div>
            </div>
        </Modal>
    );
}
