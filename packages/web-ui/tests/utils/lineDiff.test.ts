import {describe, expect, it} from 'vitest';
import {diffLines, groupDiff} from '@/utils/lineDiff';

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

describe('groupDiff', () => {
    const lines = (count: number) => Array.from({length: count}, (_, line) => `line ${line}`);
    const change = (before: string[], ...changed: number[]) =>
        before.map((text, line) => (changed.includes(line) ? `${text} changed` : text));
    const group = (before: string[], after: string[]) => groupDiff(diffLines(before, after));
    const folded = (before: string[], after: string[]) =>
        group(before, after)
            .filter((section) => section.foldable)
            .map((section) => [section.lines[0].line, section.lines.length]);

    it('folds only runs of more than eight unchanged lines', () => {
        const eight = lines(10);
        expect(folded(eight, change(eight, 0, 9))).toEqual([]);
        const nine = lines(11);
        expect(folded(nine, change(nine, 0, 10))).toEqual([[4, 3]]);
    });

    it('folds leading, middle and trailing runs and keeps the order', () => {
        const before = lines(100);
        const after = change(before, 9, 30);
        expect(folded(before, after)).toEqual([
            [3, 3],
            [13, 14],
            [34, 63],
        ]);
        expect(group(before, after).flatMap((section) => section.lines)).toEqual(
            diffLines(before, after),
        );
    });

    it('leaves a fully unchanged text expanded', () => {
        const text = lines(20);
        expect(group(text, text)).toEqual([{lines: diffLines(text, text), foldable: false}]);
    });
});
