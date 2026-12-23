import {describe, expect, it} from 'vitest';
import {diffLines} from '@/utils/lineDiff';

const MARKS = {same: ' ', added: '+', removed: '-'};
const diff = (before: string[], after: string[]) =>
    diffLines(before, after).map(
        ({kind, line}) => MARKS[kind] + (kind === 'removed' ? before : after)[line],
    );

describe('diffLines', () => {
    it('marks an inserted line and keeps the rest', () => {
        expect(diff(['SELECT *', 'FROM a'], ['SELECT *', 'FROM a', 'LIMIT 5'])).toEqual([
            ' SELECT *',
            ' FROM a',
            '+LIMIT 5',
        ]);
    });

    it('shows a changed line as removed, then added', () => {
        expect(diff(['a', 'b', 'c'], ['a', 'x', 'c'])).toEqual([' a', '-b', '+x', ' c']);
        expect(diff(['a'], ['b'])).toEqual(['-a', '+b']);
    });

    it('keeps common lines between separate changes', () => {
        expect(diff(['a', 'b', 'c', 'd'], ['x', 'b', 'c', 'c', 'y'])).toEqual([
            '-a',
            '+x',
            ' b',
            ' c',
            '-d',
            '+c',
            '+y',
        ]);
    });

    it('handles equal and empty texts', () => {
        expect(diff(['a', 'b'], ['a', 'b'])).toEqual([' a', ' b']);
        expect(diff([], ['a'])).toEqual(['+a']);
        expect(diff(['a'], [])).toEqual(['-a']);
    });

    it('replaces a changed part that is too large to compare', () => {
        const before = Array.from({length: 1200}, (_, line) => `old ${line}`);
        const after = Array.from({length: 1200}, (_, line) => `new ${line}`);
        const result = diffLines(['a', ...before, 'z'], ['a', ...after, 'z']);
        expect(result).toHaveLength(2402);
        expect(result[1]).toEqual({kind: 'removed', line: 1});
        expect(result[1201]).toEqual({kind: 'added', line: 1});
    });
});
