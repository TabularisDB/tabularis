import {describe, it, expect} from 'vitest';
import {autoMapColumns, importKeys, unmappedKeyColumns} from '@/utils/importRowModes';
import type {Index, TableColumn} from '@/types/schema';

const column = (name: string, is_pk = false): TableColumn => ({
    name,
    data_type: 'int',
    is_pk,
    is_nullable: !is_pk,
    is_auto_increment: false,
});

const index = (name: string, column_name: string, overrides: Partial<Index> = {}): Index => ({
    name,
    column_name,
    is_unique: true,
    is_primary: false,
    ...overrides,
});

describe('importKeys', () => {
    it('lists the primary key first, then each unique index in column order', () => {
        const columns = [
            column('tenant', true),
            column('id', true),
            column('email'),
            column('code'),
        ];
        const indexes = [
            index('PRIMARY', 'id', {is_primary: true, seq_in_index: 2}),
            index('PRIMARY', 'tenant', {is_primary: true, seq_in_index: 1}),
            index('uq_code', 'code', {seq_in_index: 2}),
            index('uq_code', 'tenant', {seq_in_index: 1}),
            index('uq_email', 'email'),
        ];

        expect(importKeys(columns, indexes)).toEqual([
            ['tenant', 'id'],
            ['tenant', 'code'],
            ['email'],
        ]);
    });

    it('leaves out plain, expression, partial and deferrable indexes', () => {
        const indexes = [
            index('ix_email', 'email', {is_unique: false}),
            index('uq_lower', 'lower(email)', {is_expression: true}),
            index('uq_active_email', 'email', {is_partial: true}),
            index('uq_deferrable_email', 'email', {is_deferrable: true}),
            index('uq_email_prefix', 'email', {prefix_length: 3}),
        ];

        expect(importKeys([column('id', true), column('email')], indexes)).toEqual([['id']]);
    });

    it('leaves out primary keys backed by a prefix or deferrable index', () => {
        expect(
            importKeys(
                [column('code', true)],
                [index('PRIMARY', 'code', {is_primary: true, prefix_length: 3})],
            ),
        ).toEqual([]);
        expect(
            importKeys(
                [column('id', true)],
                [index('pk_deferrable', 'id', {is_primary: true, is_deferrable: true})],
            ),
        ).toEqual([]);
    });

    it('keeps unique keys on columns that differ only in case', () => {
        expect(importKeys([column('id', true), column('ID')], [index('uq_upper', 'ID')])).toEqual([
            ['id'],
            ['ID'],
        ]);
    });

    it('is empty for a table without a primary or unique key', () => {
        expect(importKeys([column('a'), column('b')], [])).toEqual([]);
    });
});

describe('unmappedKeyColumns', () => {
    it('names the key columns no import column is mapped to', () => {
        expect(unmappedKeyColumns(['tenant', 'id'], ['tenant', 'name'])).toEqual(['id']);
        expect(unmappedKeyColumns(['tenant', 'id'], ['id', 'tenant'])).toEqual([]);
    });

    it('does not take a column that differs only in case for a key column', () => {
        expect(unmappedKeyColumns(['ID'], ['id', 'name'])).toEqual(['ID']);
    });
});

describe('autoMapColumns', () => {
    const one = (...names: string[]) => names.map((n) => [n]);

    it('maps columns that differ only in case to their exact namesakes', () => {
        expect(autoMapColumns(one('id', 'ID', 'v'), ['id', 'ID', 'v'])).toEqual(['id', 'ID', 'v']);
        expect(autoMapColumns(one('ID', 'id'), ['id', 'ID'])).toEqual(['ID', 'id']);
    });

    it('falls back to a case-insensitive match when it is unambiguous', () => {
        expect(autoMapColumns(one('Name', 'EMAIL'), ['name', 'email', 'age'])).toEqual([
            'name',
            'email',
        ]);
    });

    it('leaves a column unmapped when its name in another case fits several targets', () => {
        expect(autoMapColumns(one('Id'), ['id', 'ID'])).toEqual([null]);
    });

    it('gives each target to one column, exact matches first', () => {
        expect(autoMapColumns(one('id', 'Id'), ['id'])).toEqual(['id', null]);
        expect(autoMapColumns(one('Id', 'id'), ['id'])).toEqual([null, 'id']);
        expect(autoMapColumns(one('Name', 'NAME'), ['name'])).toEqual(['name', null]);
    });

    it('tries the sanitized name after the source header', () => {
        // `ID` is sanitized to `id` for a new table; the header picks the target.
        expect(autoMapColumns([['ID', 'id']], ['id', 'ID'])).toEqual(['ID']);
        // `Customer Name` only matches as `customer_name`.
        expect(autoMapColumns([['Customer Name', 'customer_name']], ['customer_name'])).toEqual([
            'customer_name',
        ]);
        // The sanitized name is lowercased, so it only counts when unambiguous.
        expect(autoMapColumns([['Id', 'id']], ['id', 'ID'])).toEqual([null]);
        expect(autoMapColumns([['Id', 'id']], ['id'])).toEqual(['id']);
    });

    it('skips columns without names and leaves the taken targets alone', () => {
        // The first column keeps a mapping of its own, the second is new.
        expect(autoMapColumns([[], [], ['Id']], ['id', 'other'], ['other'])).toEqual([
            null,
            null,
            'id',
        ]);
        expect(autoMapColumns(one('id'), ['id'], ['id'])).toEqual([null]);
    });

    it('leaves columns without a namesake unmapped', () => {
        expect(autoMapColumns(one('extra'), ['id'])).toEqual([null]);
        expect(autoMapColumns(one('id'), [])).toEqual([null]);
    });
});
