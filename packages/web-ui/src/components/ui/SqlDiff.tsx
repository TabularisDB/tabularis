import {useMemo} from 'react';
import DOMPurify from 'dompurify';
import clsx from 'clsx';
import {diffLines} from '@/utils/lineDiff';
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
    const diff = useMemo(() => diffLines(oldLines, newLines), [oldLines, newLines]);
    const oldHtml = useColorizedLines(oldLines);
    const newHtml = useColorizedLines(newLines);

    return (
        <pre className="whitespace-pre-wrap [overflow-wrap:anywhere] bg-base py-3 font-mono text-xs leading-5 text-primary">
            {diff.map(({kind, line}) => {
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
                            <code className="min-w-0 flex-1">
                                {(removed ? oldLines : newLines)[line]}
                            </code>
                        ) : (
                            <code
                                className="min-w-0 flex-1"
                                dangerouslySetInnerHTML={{__html: html}}
                            />
                        )}
                    </Line>
                );
            })}
        </pre>
    );
}
