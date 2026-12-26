import type {SavedQuery, SavedQueryFolder} from '@/contexts/SavedQueriesContext';
import {optionsFor, type DialectInput, type DialectOptions} from './sqlSplitter';
import {maskSqlComments} from './sqlSplitter/comments';

const FALLBACK_NAME = 'Untitled';

/** Collapses line breaks and control characters so a value stays on one comment line. */
function toCommentValue(value: string): string {
    return value.replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, ' ').trim();
}

function formatStatement(sql: string, options: DialectOptions): string {
    const source = sql.trimStart();
    const trimmed = source.trimEnd();
    // MySQL recognizes `--` as a comment only when followed by whitespace.
    const comments = maskSqlComments(source, options);
    const lastLineComment = comments.lineCommentSpans.at(-1);
    if (lastLineComment && lastLineComment.end >= trimmed.length) {
        // A semicolon inside the comment is not a terminator; preserve the comment text.
        return comments.text.trimEnd().endsWith(';') ? trimmed : `${trimmed}\n;`;
    }

    const body = trimmed.replace(/(?:\s*;)+$/, '');
    if (!body) return ';';
    // Stripping the terminator can expose a trailing line comment (e.g.
    // `SELECT 1 -- note\n;`); keep the terminator on its own line then.
    const bodyComments = maskSqlComments(body, options);
    const bodyLastComment = bodyComments.lineCommentSpans.at(-1);
    if (bodyLastComment && bodyLastComment.end >= body.length) return `${body}\n;`;
    // Preserve the existing layout for block comments.
    const lastLine = body.slice(body.lastIndexOf('\n') + 1);
    return lastLine.includes('/*') ? `${body}\n;` : `${body};`;
}

/**
 * Serializes saved queries into one SQL script. Each query gets a `-- Name:`
 * header (plus `-- Folder:` when it belongs to a known folder) followed by its
 * SQL, always terminated with `;`. Names and folders are flattened to one line
 * so they cannot break out of their comment.
 */
export function formatSavedQueriesAsSql(
    queries: readonly SavedQuery[],
    folders: readonly SavedQueryFolder[],
    dialect?: DialectInput,
): string {
    const options = optionsFor(dialect);
    const folderNames = new Map(folders.map((f) => [f.id, f.name]));
    const blocks = queries.map((query) => {
        const lines = [`-- Name: ${toCommentValue(query.name) || FALLBACK_NAME}`];
        const folderName = query.folder_id ? folderNames.get(query.folder_id) : undefined;
        if (folderName !== undefined) {
            lines.push(`-- Folder: ${toCommentValue(folderName)}`);
        }
        lines.push(formatStatement(query.sql, options));
        return lines.join('\n');
    });
    return blocks.length > 0 ? `${blocks.join('\n\n')}\n` : '';
}
