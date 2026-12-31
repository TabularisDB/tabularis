import {beforeEach, describe, it, expect, vi} from 'vitest';
import {fireEvent, render, screen, within} from '@testing-library/react';
import {DocumentView} from '@/components/ui/DocumentView';
import {DOCUMENT_RENDER_LIMIT, NESTED_RENDER_LIMIT} from '@/utils/documentView';
import {MASKED_PLACEHOLDER} from '@/utils/columnMasking';

const settings = vi.hoisted(() => ({current: {} as Record<string, unknown>}));
vi.mock('@/hooks/useSettings', () => ({useSettings: () => ({settings: settings.current})}));

beforeEach(() => {
    settings.current = {};
});

const columns = ['_id', 'name', 'owners', 'attributes', 'assets', 'note'];

function row(id: string, overrides: Partial<Record<string, unknown>> = {}) {
    const values: Record<string, unknown> = {
        _id: id,
        name: 'Ana',
        owners: ['a', 'b', 'c'],
        attributes: {color: 'red', size: {w: 1, h: 2}},
        assets: [],
        note: null,
        ...overrides,
    };
    return columns.map((column) => values[column]);
}

describe('DocumentView', () => {
    it('renders each row as one document with a field per line', () => {
        render(<DocumentView columns={columns} rows={[row('1'), row('2')]} />);
        expect(screen.getAllByRole('listitem')).toHaveLength(2);
        const first = within(screen.getAllByRole('listitem')[0]);
        expect(first.getByText('_id')).toBeInTheDocument();
        expect(first.getByText('"1"')).toBeInTheDocument();
        expect(first.getByText('"Ana"')).toBeInTheDocument();
        expect(first.getByText('null')).toBeInTheDocument();
    });

    it('summarises objects and arrays instead of printing them', () => {
        render(<DocumentView columns={columns} rows={[row('1')]} />);
        expect(screen.getByText('documentView.object')).toBeInTheDocument();
        expect(screen.getAllByText('documentView.array')).toHaveLength(2);
        expect(screen.queryByText('"red"')).not.toBeInTheDocument();
    });

    it('follows the result font setting', () => {
        render(<DocumentView columns={columns} rows={[row('1')]} />);
        expect(screen.getByRole('list')).toHaveClass('font-result');
        expect(screen.getByRole('list')).not.toHaveClass('font-mono');
    });

    it('opens and closes a nested field, one level at a time', () => {
        render(<DocumentView columns={columns} rows={[row('1')]} />);
        // Toggles follow field order: owners, attributes, assets.
        const attributes = screen.getAllByRole('button', {name: 'documentView.expand'})[1];
        expect(attributes).toHaveAttribute('aria-expanded', 'false');
        fireEvent.click(attributes);
        expect(attributes).toHaveAttribute('aria-expanded', 'true');
        expect(screen.getByText('"red"')).toBeInTheDocument();
        // The inner object stays folded until it is opened too.
        expect(screen.queryByText('w')).not.toBeInTheDocument();
        fireEvent.click(screen.getAllByRole('button', {name: 'documentView.expand'})[1]);
        expect(screen.getByText('w')).toBeInTheDocument();
        fireEvent.click(attributes);
        expect(screen.queryByText('"red"')).not.toBeInTheDocument();
    });

    it.each([
        ['added before it', ['0', '1', '2'], 1],
        ['removed before it', ['2'], 0],
        ['in another order', ['2', '1'], 1],
    ])('keeps a field open on its document with rows %s', (_, ids, position) => {
        const view = (rows: unknown[][]) => (
            <DocumentView columns={columns} rows={rows} keyColumns={['_id']} />
        );
        const openId = ids.includes('1') ? '1' : '2';
        const {rerender} = render(view([row('1'), row('2')]));
        const card = screen.getAllByRole('listitem')[Number(openId) - 1];
        fireEvent.click(within(card).getAllByRole('button', {name: 'documentView.expand'})[0]);

        rerender(view(ids.map((id) => row(id))));
        const isOpen = screen
            .getAllByRole('listitem')
            .map((item) => within(item).queryByText('"a"') !== null);
        expect(isOpen).toEqual(ids.map((_id, index) => index === position));
    });

    it('closes the fields of a document that is gone', () => {
        const view = (rows: unknown[][]) => (
            <DocumentView columns={columns} rows={rows} keyColumns={['_id']} />
        );
        const {rerender} = render(view([row('1'), row('2')]));
        fireEvent.click(screen.getAllByRole('button', {name: 'documentView.expand'})[0]);
        rerender(view([row('2')]));
        expect(screen.queryByText('"a"')).not.toBeInTheDocument();
    });

    it('names array items by index', () => {
        render(<DocumentView columns={['owners']} rows={[[['x', 'y']]]} />);
        fireEvent.click(screen.getByRole('button', {name: 'documentView.expand'}));
        expect(screen.getByText('0')).toBeInTheDocument();
        expect(screen.getByText('"y"')).toBeInTheDocument();
    });

    it('gives empty containers a toggle that opens to nothing', () => {
        render(<DocumentView columns={['assets']} rows={[[[]]]} />);
        const toggle = screen.getByRole('button', {name: 'documentView.expand'});
        fireEvent.click(toggle);
        expect(toggle).toHaveAttribute('aria-expanded', 'true');
        expect(screen.getAllByText('assets')).toHaveLength(1);
    });

    it('shows BSON types the way a Mongo shell writes them', () => {
        render(
            <DocumentView
                columns={['_id', 'ref', 'at', 'price']}
                rows={[
                    [
                        {$uuid: '00f5cca7-0987-4c5f-87d4-5671e95697c8'},
                        {$oid: '65f0c0ffee0123456789abcd'},
                        {$date: '2026-04-24T22:03:44.845Z'},
                        {$numberDecimal: '19.99'},
                    ],
                ]}
            />,
        );
        expect(
            screen.getByText("UUID('00f5cca7-0987-4c5f-87d4-5671e95697c8')"),
        ).toBeInTheDocument();
        expect(screen.getByText("ObjectId('65f0c0ffee0123456789abcd')")).toBeInTheDocument();
        expect(screen.getByText('2026-04-24T22:03:44.845Z')).toBeInTheDocument();
        expect(screen.getByText("Decimal128('19.99')")).toBeInTheDocument();
    });

    it('does not fold a typed value as if it were a nested object', () => {
        render(<DocumentView columns={['_id']} rows={[[{$uuid: 'u'}]]} />);
        expect(screen.queryByRole('button')).not.toBeInTheDocument();
    });

    it('decodes typed values inside nested objects and arrays', () => {
        render(<DocumentView columns={['owners']} rows={[[[{id: {$uuid: 'u-1'}}]]]} />);
        fireEvent.click(screen.getAllByRole('button', {name: 'documentView.expand'})[0]);
        fireEvent.click(screen.getAllByRole('button', {name: 'documentView.expand'})[0]);
        expect(screen.getByText("UUID('u-1')")).toBeInTheDocument();
    });

    it('shows numbers and booleans as written', () => {
        render(<DocumentView columns={['n', 'ok']} rows={[[42, false]]} />);
        expect(screen.getByText('42')).toBeInTheDocument();
        expect(screen.getByText('false')).toBeInTheDocument();
    });

    it.each([
        ['string', 'x'.repeat(5000), 'x'.repeat(5000)],
        [
            'binary value',
            {$binary: {base64: 'x'.repeat(5000), subType: '00'}},
            `BinData(0, '${'x'.repeat(5000)}')`,
        ],
    ])('cuts a very long %s until the full value is asked for', (_, value, text) => {
        const {container} = render(<DocumentView columns={['blob']} rows={[[value]]} />);
        expect(container.innerHTML.length).toBeLessThan(2000);
        expect(container.textContent).toContain('…');

        fireEvent.click(
            screen.getByRole('button', {name: 'documentView.showFull', expanded: false}),
        );
        expect(container.textContent).toContain(text);

        fireEvent.click(
            screen.getByRole('button', {name: 'documentView.showPreview', expanded: true}),
        );
        expect(container.textContent).not.toContain(text);
    });

    it.each([
        ['array', Array.from({length: NESTED_RENDER_LIMIT + 5}, (_, i) => `item-${i}`)],
        [
            'object',
            Object.fromEntries(
                Array.from({length: NESTED_RENDER_LIMIT + 5}, (_, i) => [`k${i}`, `item-${i}`]),
            ),
        ],
    ])('renders a bounded number of children of an open %s', (_, value) => {
        render(<DocumentView columns={['items']} rows={[[value]]} />);
        fireEvent.click(screen.getByRole('button', {name: 'documentView.expand'}));
        expect(screen.getAllByText(/^"item-/)).toHaveLength(NESTED_RENDER_LIMIT);

        fireEvent.click(screen.getByRole('button', {name: 'documentView.showMore'}));
        expect(screen.getAllByText(/^"item-/)).toHaveLength(NESTED_RENDER_LIMIT + 5);
        expect(
            screen.queryByRole('button', {name: 'documentView.showMore'}),
        ).not.toBeInTheDocument();
    });

    it('lets the user select and copy values, despite the app-wide no-select rule', () => {
        render(<DocumentView columns={['name']} rows={[['Ana']]} />);
        expect(screen.getByRole('list').className).toContain('select-text');
        // The fold toggles stay out of a selection.
        render(<DocumentView columns={['owners']} rows={[[['x']]]} />);
        expect(screen.getByRole('button').className).toContain('select-none');
    });

    it('says so when there are no documents', () => {
        render(<DocumentView columns={columns} rows={[]} />);
        expect(screen.getByText('documentView.noDocuments')).toBeInTheDocument();
        expect(screen.queryByRole('list')).not.toBeInTheDocument();
    });

    it('renders a bounded number of documents and loads more on request', () => {
        const rows = Array.from({length: DOCUMENT_RENDER_LIMIT + 5}, (_, i) => [String(i)]);
        render(<DocumentView columns={['_id']} rows={rows} />);
        expect(screen.getAllByRole('listitem')).toHaveLength(DOCUMENT_RENDER_LIMIT);
        fireEvent.click(screen.getByRole('button', {name: 'documentView.showMore'}));
        expect(screen.getAllByRole('listitem')).toHaveLength(DOCUMENT_RENDER_LIMIT + 5);
        expect(
            screen.queryByRole('button', {name: 'documentView.showMore'}),
        ).not.toBeInTheDocument();
    });

    describe('sensitive fields', () => {
        const SECRET = 'ana@example.com';
        const user = {email: SECRET, city: 'Porto', contacts: [{email: SECRET, kind: 'work'}]};
        const renderUser = (props: {tableName?: string; connectionId?: string} = {}) =>
            render(
                <DocumentView
                    columns={Object.keys(user)}
                    rows={[Object.values(user)]}
                    tableName="users"
                    connectionId="conn-1"
                    {...props}
                />,
            );

        const openContact = () => {
            fireEvent.click(screen.getByRole('button', {name: 'documentView.expand'}));
            fireEvent.click(screen.getByRole('button', {name: 'documentView.expand'}));
        };

        it('masks them by default and leaves the others readable', () => {
            const {container} = renderUser();
            expect(screen.getByText(MASKED_PLACEHOLDER)).toBeInTheDocument();
            expect(screen.getByText('"Porto"')).toBeInTheDocument();
            expect(container.innerHTML).not.toContain(SECRET);
        });

        it('masks them inside nested objects and arrays', () => {
            const {container} = renderUser();
            openContact();
            expect(screen.getByText('"work"')).toBeInTheDocument();
            expect(screen.getAllByText(MASKED_PLACEHOLDER)).toHaveLength(2);
            expect(container.innerHTML).not.toContain(SECRET);
        });

        it('keeps a long value out of the page', () => {
            const long = 'x'.repeat(5000);
            const {container} = render(<DocumentView columns={['password']} rows={[[long]]} />);
            expect(screen.getByText(MASKED_PLACEHOLDER)).toBeInTheDocument();
            expect(container.innerHTML).not.toContain('xxx');
        });

        it('does not let a masked object be opened', () => {
            const {container} = render(
                <DocumentView columns={['password']} rows={[[{hash: 'abc123'}]]} />,
            );
            expect(screen.queryByRole('button')).not.toBeInTheDocument();
            expect(container.innerHTML).not.toContain('abc123');
        });

        it('shows everything when masking is off', () => {
            settings.current = {columnMaskingEnabled: false};
            renderUser();
            expect(screen.getByText(`"${SECRET}"`)).toBeInTheDocument();
            expect(screen.queryByText(MASKED_PLACEHOLDER)).not.toBeInTheDocument();
        });

        it('follows the overrides of its connection, nested paths included', () => {
            settings.current = {
                columnMaskingOverrides: {
                    'conn-1': {include: ['users.city'], exclude: ['users.contacts.email']},
                },
            };
            const {container} = renderUser();
            // `email` by pattern, `city` by override.
            expect(screen.getAllByText(MASKED_PLACEHOLDER)).toHaveLength(2);
            expect(container.innerHTML).not.toContain('Porto');
            openContact();
            expect(screen.getByText(`"${SECRET}"`)).toBeInTheDocument();
        });

        it('ignores the overrides of another connection', () => {
            settings.current = {
                columnMaskingOverrides: {'conn-1': {include: ['users.city'], exclude: []}},
            };
            renderUser({connectionId: 'conn-2'});
            expect(screen.getByText('"Porto"')).toBeInTheDocument();
        });
    });
});
