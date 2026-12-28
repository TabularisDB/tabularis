import type {QueryResult} from '@/types/editor';

// Execute only the notebook fixtures' single-column SQL dialect. Each RPC
// connection owns its table; unsupported statements must not silently succeed.
export function createScratchDatabase() {
    let table: number[] | undefined;
    const write = (affected_rows: number): QueryResult => ({columns: [], rows: [], affected_rows});

    function execute(query: string): QueryResult {
        const sql = query.trim().replace(/;$/, '');
        const literal = /^SELECT (-?\d+)$/i.exec(sql);
        if (literal) return {columns: [literal[1]], rows: [[Number(literal[1])]], affected_rows: 0};
        if (/^CREATE TABLE scratch\(n INTEGER\)$/i.test(sql)) {
            if (table) throw new Error('Table already exists');
            table = [];
            return write(0);
        }
        if (!table) throw new Error('Missing scratch table');
        const insert = /^INSERT INTO scratch VALUES \((-?\d+)\)$/i.exec(sql);
        if (insert) {
            table.push(Number(insert[1]));
            return write(1);
        }
        const update = /^UPDATE scratch SET n = (-?\d+)$/i.exec(sql);
        if (update) {
            table.fill(Number(update[1]));
            return write(table.length);
        }
        const remove = /^DELETE FROM scratch(?: WHERE n = (-?\d+))?$/i.exec(sql);
        if (remove) {
            const before = table.length;
            table = remove[1] === undefined ? [] : table.filter((n) => n !== Number(remove[1]));
            return write(before - table.length);
        }
        if (/^SELECT n FROM scratch ORDER BY n$/i.test(sql)) {
            const rows = [...table].sort((a, b) => a - b).map((n) => [n]);
            return {columns: ['n'], rows, affected_rows: 0};
        }
        throw new Error(`Unsupported fixture SQL: ${query}`);
    }

    execute('CREATE TABLE scratch(n INTEGER)');
    execute('INSERT INTO scratch VALUES (41)');
    const values = () => execute('SELECT n FROM scratch ORDER BY n').rows.map(([n]) => n);
    return {execute, values};
}
