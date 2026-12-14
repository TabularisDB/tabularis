import {describe, expect, it} from 'vitest';
import {dialectOptions} from '@/utils/sqlSplitter';
import {
    getTrailingLineCommentEnding,
    trimSqlPreservingTrailingLineComment,
} from '@/utils/sqlSplitter/comments';

const mysql = dialectOptions('mysql');

describe('trailing MySQL line comments', () => {
    it.each(['\n', '\r\n'])(
        'keeps the original %j terminator after a bare comment marker',
        (ending) => {
            const source = `name ASC --${ending}`;
            expect(getTrailingLineCommentEnding(source, mysql)).toBe(ending);
            expect(trimSqlPreservingTrailingLineComment(source, mysql)).toBe(source);
        },
    );

    it('appends LF to a genuine unterminated comment', () => {
        expect(trimSqlPreservingTrailingLineComment('name ASC -- note', mysql)).toBe(
            'name ASC -- note\n',
        );
    });

    it('keeps --1 as subtraction and breaks the line after a bare trailing --', () => {
        // `--1` is subtraction in MySQL, so nothing follows a comment boundary.
        const subtraction = 'name ASC --1';
        expect(getTrailingLineCommentEnding(subtraction, mysql)).toBeNull();
        expect(trimSqlPreservingTrailingLineComment(subtraction, mysql)).toBe(subtraction);

        // A bare `--` at EOF is subtraction on its own, but SQL appended
        // directly after it supplies the whitespace that turns it into a
        // comment (e.g. ` LIMIT 100`). It must get a line break, exactly like a
        // genuine trailing comment, so the appended SQL stays executable.
        const bareMarker = 'name ASC --';
        expect(getTrailingLineCommentEnding(bareMarker, mysql)).toBeNull();
        expect(trimSqlPreservingTrailingLineComment(bareMarker, mysql)).toBe('name ASC --\n');
    });
});
