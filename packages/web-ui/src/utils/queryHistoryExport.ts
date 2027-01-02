import type {QueryHistoryEntry} from '@/types/queryHistory';
import {formatHistoryTimestamp} from './queryHistoryDetails';
import {formatDuration} from './formatTime';
import {optionsFor, type DialectInput, type DialectOptions} from './sqlSplitter';
import {maskSqlComments} from './sqlSplitter/comments';

function terminateSql(rawSql: string, options: DialectOptions): string {
    const trimmed = rawSql.trimEnd();
    // MySQL needs whitespace or a control character after `--`; scan before trimming.
    const comments = maskSqlComments(rawSql, options);
    if (comments.text.trimEnd().endsWith(';')) {
        return trimmed;
    }
    const lastLineComment = comments.lineCommentSpans.at(-1);
    if (lastLineComment && lastLineComment.end >= trimmed.length) {
        return `${trimmed}\n;`;
    }
    return `${trimmed};`;
}

/** Serializes entries in the supplied order, trimming trailing SQL whitespace. */
export function formatQueryHistoryAsSql(
    entries: readonly QueryHistoryEntry[],
    timeZone?: string,
    dialect?: DialectInput,
): string {
    const options = optionsFor(dialect);
    const blocks = entries.map((entry) => {
        const timestamp = formatHistoryTimestamp(entry.executedAt, timeZone)
            .replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, ' ')
            .trim();
        const status = entry.status === 'error' ? 'failed' : 'success';
        const duration =
            entry.executionTimeMs === null ? '' : ` · ${formatDuration(entry.executionTimeMs)}`;
        const lines = [`-- ${timestamp} · ${status}${duration}`];
        if (entry.status === 'error' && entry.error) {
            const errorLines = entry.error.split(/\r\n|[\n\r\u0085\u2028\u2029]/u);
            lines.push(
                ...errorLines.map((line, index) => `-- ${index === 0 ? 'ERROR: ' : ''}${line}`),
            );
        }
        lines.push(terminateSql(entry.sql, options));
        return lines.join('\n');
    });
    return blocks.length ? `${blocks.join('\n\n')}\n` : '';
}
