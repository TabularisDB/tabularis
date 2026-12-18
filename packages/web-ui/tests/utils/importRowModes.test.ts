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

    it('leaves out plain, expression and partial indexes', () => {
        const indexes = [
            index('ix_email', 'email', {is_unique: false}),
            index('uq_lower', 'lower(email)', {is_expression: true}),
            index('uq_active_email', 'email', {is_partial: true}),
            index('uq_email_prefix', 'email', {prefix_length: 3}),
        ];

        expect(importKeys([column('id', true), column('email')], indexes)).toEqual([['id']]);
    });

    it('leaves out primary keys backed by a prefix index', () => {
        const indexes = [index('PRIMARY', 'code', {is_primary: true, prefix_length: 3})];

        expect(importKeys([column('code', true)], indexes)).toEqual([]);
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
    it('maps columns that differ only in case to their exact namesakes', () => {
        expect(autoMapColumns(['id', 'ID', 'v'], ['id', 'ID', 'v'])).toEqual(['id', 'ID', 'v']);
        expect(autoMapColumns(['ID', 'id'], ['id', 'ID'])).toEqual(['ID', 'id']);
    });

    it('falls back to a case-insensitive match when it is unambiguous', () => {
        expect(autoMapColumns(['Name', 'EMAIL'], ['name', 'email', 'age'])).toEqual([
            'name',
            'email',
        ]);
    });

    it('leaves a column unmapped when its name in another case fits several targets', () => {
        expect(autoMapColumns(['Id'], ['id', 'ID'])).toEqual([null]);
    });

    it('does not reuse a target that another column matches exactly', () => {
        expect(autoMapColumns(['id', 'Id'], ['id'])).toEqual(['id', null]);
        expect(autoMapColumns(['Id', 'id'], ['id'])).toEqual([null, 'id']);
    });

    it('leaves columns without a namesake unmapped', () => {
        expect(autoMapColumns(['extra'], ['id'])).toEqual([null]);
        expect(autoMapColumns(['id'], [])).toEqual([null]);
    });
});
