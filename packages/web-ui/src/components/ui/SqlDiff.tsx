import {Fragment, useMemo, useState} from 'react';
import {useTranslation} from 'react-i18next';
import DOMPurify from 'dompurify';
import clsx from 'clsx';
import {ChevronsDownUp, ChevronsUpDown} from 'lucide-react';
import {diffLines, groupDiff, type DiffLine} from '@/utils/lineDiff';
import {useColorizedSql} from '@/utils/sqlHighlight';

/** One HTML string for each line of `lines`, or null until Monaco has highlighted them. */
function useColorizedLines(lines: string[]): string[] | null {
    // Monaco renders spaces as non-breaking. The pre already preserves indentation.
    const html = useColorizedSql(lines.join('\n'))?.replaceAll('\u00a0', ' ');
    const colorized = html === undefined ? [] : DOMPurify.sanitize(html).split('<br>');
    return colorized.length >= lines.length ? colorized : null;
}

/** What changes from `before` to `after`, line by line. */
export function SqlDiff({before, after}: {before: string; after: string}) {
    const oldLines = useMemo(() => before.split(/\r?\n/), [before]);
    const newLines = useMemo(() => after.split(/\r?\n/), [after]);
    const sections = useMemo(() => groupDiff(diffLines(oldLines, newLines)), [oldLines, newLines]);
    const [expanded, setExpanded] = useState<ReadonlySet<number>>(new Set());
    const {t} = useTranslation();
    const oldHtml = useColorizedLines(oldLines);
    const newHtml = useColorizedLines(newLines);

    const renderLine = ({kind, line}: DiffLine) => {
        const removed = kind === 'removed';
        const Line = removed ? 'del' : kind === 'added' ? 'ins' : 'span';
        const html = (removed ? oldHtml : newHtml)?.[line];
        return (
            <Line
                key={`${removed ? 'old' : 'new'}-${line}`}
                className={clsx(
                    'flex min-h-5 px-3 no-underline',
                    kind === 'added' && 'bg-accent-success/10',
                    // Copying the diff copies the suggested SQL.
                    removed && 'select-none bg-accent-error/10',
                )}
            >
                <span
                    aria-hidden="true"
                    className={clsx(
                        'w-4 shrink-0 select-none',
                        removed ? 'text-accent-error' : 'text-accent-success',
                    )}
                >
                    {removed ? '−' : kind === 'added' ? '+' : ''}
                </span>
                {html === undefined ? (
                    <code className="min-w-0 flex-1">{(removed ? oldLines : newLines)[line]}</code>
                ) : (
                    <code className="min-w-0 flex-1" dangerouslySetInnerHTML={{__html: html}} />
                )}
            </Line>
        );
    };

    return (
        <pre className="whitespace-pre-wrap [overflow-wrap:anywhere] bg-base py-3 font-mono text-xs leading-5 text-primary">
            {sections.map(({lines, foldable}) => {
                if (!foldable)
                    return <Fragment key={lines[0].line}>{lines.map(renderLine)}</Fragment>;
                const id = lines[0].line;
                const open = expanded.has(id);
                return (
                    <Fragment key={`fold-${id}`}>
                        <button
                            type="button"
                            aria-expanded={open}
                            onClick={() =>
                                setExpanded((current) => {
                                    const next = new Set(current);
                                    if (!next.delete(id)) next.add(id);
                                    return next;
                                })
                            }
                            className="flex w-full select-none items-center justify-center gap-1.5 border-y border-default bg-surface-secondary px-3 py-1 font-sans text-secondary hover:text-primary focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus pointer-coarse:min-h-touch"
                        >
                            {open ? <ChevronsDownUp size={14} /> : <ChevronsUpDown size={14} />}
                            {t(open ? 'ai.hideUnchangedLines' : 'ai.showUnchangedLines', {
                                count: lines.length,
                            })}
                        </button>
                        {open && lines.map(renderLine)}
                    </Fragment>
                );
            })}
        </pre>
    );
}
