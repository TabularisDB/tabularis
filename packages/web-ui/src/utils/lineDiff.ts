export interface DiffLine {
    kind: 'same' | 'added' | 'removed';
    /** Index in the old lines for `removed`, in the new lines otherwise. */
    line: number;
}

// Above this many comparisons the changed part is shown as one replacement.
const MAX_CELLS = 1_000_000;

/** A line diff of two texts, as the shortest list of removed and added lines. */
export function diffLines(before: readonly string[], after: readonly string[]): DiffLine[] {
    let start = 0;
    while (start < before.length && start < after.length && before[start] === after[start]) {
        start++;
    }
    let oldEnd = before.length;
    let newEnd = after.length;
    while (oldEnd > start && newEnd > start && before[oldEnd - 1] === after[newEnd - 1]) {
        oldEnd--;
        newEnd--;
    }

    // common[i][j]: the longest common subsequence of before[i..] and after[j..].
    const rows = oldEnd - start;
    const columns = newEnd - start;
    const comparable = rows * columns <= MAX_CELLS;
    const common = Array.from({length: comparable ? rows + 1 : 0}, () =>
        new Array<number>(columns + 1).fill(0),
    );
    for (let i = common.length - 2; i >= 0; i--) {
        for (let j = columns - 1; j >= 0; j--) {
            common[i][j] =
                before[start + i] === after[start + j]
                    ? common[i + 1][j + 1] + 1
                    : Math.max(common[i + 1][j], common[i][j + 1]);
        }
    }

    const result: DiffLine[] = [];
    for (let line = 0; line < start; line++) result.push({kind: 'same', line});
    let i = 0;
    let j = 0;
    while (i < rows || j < columns) {
        if (comparable && i < rows && j < columns && before[start + i] === after[start + j]) {
            result.push({kind: 'same', line: start + j});
            i++;
            j++;
        } else if (
            i < rows &&
            (j >= columns || !comparable || common[i + 1][j] >= common[i][j + 1])
        ) {
            result.push({kind: 'removed', line: start + i++});
        } else {
            result.push({kind: 'added', line: start + j++});
        }
    }
    for (let line = newEnd; line < after.length; line++) result.push({kind: 'same', line});
    return result;
}

export interface DiffSection {
    lines: DiffLine[];
    foldable: boolean;
}

const MAX_UNFOLDED_RUN = 8;
const CONTEXT_LINES = 3;

/** Splits a diff into sections, marking the middle of long unchanged runs as foldable. */
export function groupDiff(diff: readonly DiffLine[]): DiffSection[] {
    if (diff.every(({kind}) => kind === 'same')) return [{lines: [...diff], foldable: false}];
    const sections: DiffSection[] = [];
    let shown = 0;
    let start = 0;
    while (start < diff.length) {
        let end = start;
        while (end < diff.length && diff[end].kind === 'same') end++;
        if (end - start > MAX_UNFOLDED_RUN) {
            const from = start + CONTEXT_LINES;
            const to = end - CONTEXT_LINES;
            sections.push(
                {lines: diff.slice(shown, from), foldable: false},
                {lines: diff.slice(from, to), foldable: true},
            );
            shown = to;
        }
        start = end + 1;
    }
    if (shown < diff.length) sections.push({lines: diff.slice(shown), foldable: false});
    return sections;
}
