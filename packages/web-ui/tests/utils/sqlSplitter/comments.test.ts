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

    it('keeps bare -- at EOF and --1 as data', () => {
        for (const source of ['name ASC --', 'name ASC --1']) {
            expect(getTrailingLineCommentEnding(source, mysql)).toBeNull();
            expect(trimSqlPreservingTrailingLineComment(source, mysql)).toBe(source);
        }
    });
});
