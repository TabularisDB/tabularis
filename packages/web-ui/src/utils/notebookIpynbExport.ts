import type {NotebookCell} from '@/types/notebook';

// nbformat 4.5 is the first minor version with cell ids.
const NBFORMAT = 4;
const NBFORMAT_MINOR = 5;
const CELL_ID = /^[a-zA-Z0-9_-]{1,64}$/;

interface IpynbCellBase {
    id: string;
    metadata: Record<string, never>;
    source: string;
}

export type IpynbCell =
    | (IpynbCellBase & {cell_type: 'markdown'})
    | (IpynbCellBase & {cell_type: 'code'; execution_count: null; outputs: []});

export interface IpynbNotebook {
    nbformat: typeof NBFORMAT;
    nbformat_minor: typeof NBFORMAT_MINOR;
    metadata: {title: string; language_info: {name: 'sql'}};
    cells: IpynbCell[];
}

/**
 * The notebook's cell ids where nbformat accepts them, so a re-export keeps
 * them. Any other id (empty, too long, other characters or repeated) is
 * replaced by `cell-N`, skipping ids already taken.
 */
function ipynbCellIds(cells: readonly NotebookCell[]): string[] {
    const taken = new Set<string>();
    const kept = cells.map((cell) => {
        if (!CELL_ID.test(cell.id) || taken.has(cell.id)) return null;
        taken.add(cell.id);
        return cell.id;
    });
    let next = 1;
    return kept.map((id) => {
        if (id !== null) return id;
        while (taken.has(`cell-${next}`)) next++;
        taken.add(`cell-${next}`);
        return `cell-${next}`;
    });
}

/**
 * Builds a source-only Jupyter notebook (nbformat 4.5) in notebook order:
 * Markdown cells become Markdown cells and SQL cells become code cells, with
 * SQL as the notebook language. Every cell is kept, blank ones included, and
 * its source is copied exactly: placeholders, parameters and cell references
 * are not expanded. No kernel is set, execution counts and outputs are empty,
 * and parameter values, connection settings, history, results and charts are
 * left out.
 */
export function exportNotebookToIpynb(
    title: string,
    cells: readonly NotebookCell[],
): IpynbNotebook {
    const ids = ipynbCellIds(cells);
    // Keys in sorted order, as Jupyter writes them, so a save there is a small diff.
    return {
        cells: cells.map((cell, index): IpynbCell =>
            cell.type === 'sql'
                ? {
                      cell_type: 'code',
                      execution_count: null,
                      id: ids[index],
                      metadata: {},
                      outputs: [],
                      source: cell.content,
                  }
                : {cell_type: 'markdown', id: ids[index], metadata: {}, source: cell.content},
        ),
        metadata: {language_info: {name: 'sql'}, title},
        nbformat: NBFORMAT,
        nbformat_minor: NBFORMAT_MINOR,
    };
}
