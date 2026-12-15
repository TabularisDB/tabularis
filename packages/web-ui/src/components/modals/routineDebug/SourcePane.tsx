import {useEffect, useMemo, useRef, type ReactNode} from 'react';
import {useTranslation} from 'react-i18next';
import {ArrowRight, Circle, FileCode2} from 'lucide-react';
import type {DebugBreakpoint, DebugRead, DebugSnapshot, DebugSource} from '@/types/routineDebug';
import {scanNonCodeSpans, type DialectInput} from '@/utils/sqlSplitter';
import {ReadNotice} from './ReadNotice';

// Highlight common SQL tokens without formatting the source or changing native line numbers.
function sourceLines(text: string, syntax: DialectInput) {
    const lines: ReactNode[][] = [[]];
    const append = (part: string, style?: string) => {
        part.split(/\r?\n/).forEach((piece, index) => {
            if (index) lines.push([]);
            const row = lines[lines.length - 1];
            if (piece)
                row.push(
                    style ? (
                        <span key={row.length} className={style}>
                            {piece}
                        </span>
                    ) : (
                        piece
                    ),
                );
        });
    };
    const tokens =
        /\b(?:procedure|function|return|returns|begin|end|declare|is|as|in|out|inout|if|then|else|elsif|case|when|loop|while|for|exception|raise|select|from|where|into|insert|values|update|set|delete|and|or|not|null|commit|rollback|number|varchar2|integer|boolean|\d+(?:\.\d+)?)\b/gi;
    const code = (part: string) => {
        let start = 0;
        for (const match of part.matchAll(tokens)) {
            append(part.slice(start, match.index));
            append(
                match[0],
                /^\d/.test(match[0]) ? 'text-semantic-number' : 'font-semibold text-accent',
            );
            start = match.index + match[0].length;
        }
        append(part.slice(start));
    };
    let cursor = 0;
    for (const {start, end} of scanNonCodeSpans(text, syntax)) {
        code(text.slice(cursor, start));
        const part = text.slice(start, end);
        append(
            part,
            part.startsWith('--') || part.startsWith('/*')
                ? 'italic text-muted'
                : 'text-semantic-string',
        );
        cursor = end;
    }
    code(text.slice(cursor));
    if (lines.length > 1 && text.endsWith('\n')) lines.pop();
    return lines;
}

interface Props {
    source: DebugRead<DebugSource>;
    syntax: DialectInput;
    snapshot: DebugSnapshot | null;
    disabled: boolean;
    onChange: (points: DebugBreakpoint[]) => void;
}

export function SourcePane({source, syntax, snapshot, disabled, onChange}: Props) {
    const {t} = useTranslation();
    const viewport = useRef<HTMLDivElement>(null);
    const currentRow = useRef<HTMLDivElement>(null);
    const file = 'value' in source ? source.value : undefined;
    const text = file?.text;
    const lines = useMemo(() => (text ? sourceLines(text, syntax) : []), [text, syntax]);
    const stop = snapshot?.stop;
    const location = stop?.state === 'available' || stop?.state === 'partial' ? stop.value : null;
    const current =
        snapshot?.execution === 'paused' && location && location.source_id === file?.source_id
            ? location.line
            : null;
    const points = snapshot?.breakpoints;
    const breakpoints = points && 'value' in points ? points.value : [];
    const marked = new Set(
        breakpoints.filter((bp) => bp.source_id === file?.source_id).map((bp) => bp.line),
    );

    useEffect(() => {
        const panel = viewport.current;
        const row = currentRow.current;
        if (!panel || !row) return;
        const top = row.getBoundingClientRect().top - panel.getBoundingClientRect().top;
        if (top < 0 || top + row.offsetHeight > panel.clientHeight)
            panel.scrollTop += top - panel.clientHeight / 2 + row.offsetHeight / 2;
    }, [current, file?.source_id]);

    return (
        <section
            aria-label={t('routineDebug.source')}
            className="flex min-h-0 min-w-0 flex-col bg-base max-md:h-[38dvh]"
        >
            <h3 className="flex items-center gap-2 border-b border-default bg-elevated px-4 py-3 text-sm font-semibold">
                <FileCode2 size={16} className="text-accent" aria-hidden />
                {t('routineDebug.source')}
                {current && (
                    <span className="ml-auto flex items-center gap-1 font-mono text-xs text-accent">
                        <ArrowRight size={14} aria-hidden />
                        {current}
                    </span>
                )}
            </h3>
            <ReadNotice data={source} />
            {points && <ReadNotice data={points} />}
            {stop && snapshot?.execution === 'paused' && <ReadNotice data={stop} />}
            {file && (
                <div
                    ref={viewport}
                    className="min-h-0 overflow-auto py-2 font-mono text-[13px] leading-6"
                >
                    <div className="w-max min-w-full">
                        {lines.map((content, index) => {
                            const line = index + 1;
                            const active = current === line;
                            const selected = marked.has(line);
                            return (
                                <div
                                    key={line}
                                    ref={active ? currentRow : undefined}
                                    className={`group flex items-stretch ${active ? 'bg-surface-secondary' : ''}`}
                                >
                                    <button
                                        type="button"
                                        aria-label={t('routineDebug.breakpoint', {line})}
                                        aria-pressed={selected}
                                        tabIndex={line === (current ?? 1) ? 0 : -1}
                                        aria-keyshortcuts="ArrowDown ArrowUp Home End"
                                        onKeyDown={(event) => {
                                            const row = event.currentTarget.parentElement;
                                            const next = {
                                                ArrowUp: row?.previousElementSibling,
                                                ArrowDown: row?.nextElementSibling,
                                                Home: row?.parentElement?.firstElementChild,
                                                End: row?.parentElement?.lastElementChild,
                                            }[event.key];
                                            if (next) {
                                                event.preventDefault();
                                                next.querySelector('button')?.focus();
                                            }
                                        }}
                                        aria-current={active ? 'step' : undefined}
                                        disabled={disabled}
                                        className={`sticky left-0 flex shrink-0 items-center gap-1 border-r border-default px-2 text-xs tabular-nums enabled:not-focus-visible:hover:bg-surface-secondary focus-visible:bg-base focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus pointer-coarse:min-h-touch ${active ? 'bg-surface-secondary text-accent' : 'bg-base text-muted'}`}
                                        onClick={() =>
                                            onChange(
                                                selected
                                                    ? breakpoints.filter(
                                                          (bp) =>
                                                              bp.source_id !== file.source_id ||
                                                              bp.line !== line,
                                                      )
                                                    : [
                                                          ...breakpoints,
                                                          {source_id: file.source_id, line},
                                                      ],
                                            )
                                        }
                                    >
                                        <span className="flex size-4 items-center justify-center">
                                            {selected ? (
                                                <Circle
                                                    size={11}
                                                    className="fill-accent-error stroke-primary"
                                                    aria-hidden
                                                />
                                            ) : (
                                                !disabled && (
                                                    <Circle
                                                        size={10}
                                                        className="invisible group-hover:visible"
                                                        aria-hidden
                                                    />
                                                )
                                            )}
                                        </span>
                                        <span className="w-7 text-right">{line}</span>
                                        <span className="w-4">
                                            {active && (
                                                <ArrowRight size={16} strokeWidth={3} aria-hidden />
                                            )}
                                        </span>
                                    </button>
                                    <code
                                        dir="ltr"
                                        className={`self-center whitespace-pre px-3 font-mono ${active ? '[&_span]:text-primary' : ''}`}
                                    >
                                        {content}
                                    </code>
                                </div>
                            );
                        })}
                    </div>
                </div>
            )}
        </section>
    );
}
