import {expect, it} from 'vitest';
import {createScratchDatabase} from './scratchDatabase';

it('executes scratch statements in order on independent connections', () => {
    const a = createScratchDatabase();
    const b = createScratchDatabase();
    expect(a.execute('INSERT INTO scratch VALUES (7)').affected_rows).toBe(1);
    expect(a.values()).toEqual([7, 41]);
    expect(a.execute('DELETE FROM scratch WHERE n = 9').affected_rows).toBe(0);
    expect(a.execute('UPDATE scratch SET n = 12').affected_rows).toBe(2);
    expect(a.values()).toEqual([12, 12]);
    expect(a.execute('DELETE FROM scratch WHERE n = 12').affected_rows).toBe(2);
    expect(a.values()).toEqual([]);
    expect(b.values()).toEqual([41]);
    expect(() => b.execute('DELETE FROM missing')).toThrow('Unsupported fixture SQL');
});
