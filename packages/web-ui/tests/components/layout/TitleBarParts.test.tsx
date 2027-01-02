import {render, screen} from '@testing-library/react';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {ActiveTabPath, TitleBarBrand, TitleBarPath} from '@/components/layout/TitleBarParts';
import {TITLE_BAR_ITEMS, type TitleBarItem} from '@/contexts/SettingsContext';

const titleBar = vi.hoisted(() => ({items: [] as readonly TitleBarItem[]}));
vi.mock('@/hooks/useOverlayTitleBar', () => ({useOverlayTitleBar: () => titleBar}));
const editor = vi.hoisted((): {activeTab: object | null} => ({activeTab: null}));
vi.mock('@/hooks/useEditor', () => ({useEditor: () => editor}));
const database = vi.hoisted((): Record<string, unknown> => ({}));
vi.mock('@/hooks/useDatabase', () => ({useDatabase: () => database}));

beforeEach(() => {
    titleBar.items = TITLE_BAR_ITEMS;
});

describe('TitleBarPath', () => {
    const path = <TitleBarPath connection="Local" database="shop" schema="public" table="orders" />;

    it('joins the connection, database, schema and table', () => {
        render(path);
        expect(screen.getByTitle('Local › shop › public › orders')).toHaveTextContent(
            'Local › shop › public › orders',
        );
    });

    it('leaves out what is missing, but not parts with the same name', () => {
        const {rerender} = render(
            <TitleBarPath connection="Local" database="shop" schema={null} />,
        );
        expect(screen.getByText('Local › shop')).toBeInTheDocument();
        rerender(<TitleBarPath connection="shop" database="shop" schema="public" table="shop" />);
        expect(screen.getByText('shop › shop › public › shop')).toBeInTheDocument();
    });

    it('shortens the path of a local database, not the name of one on a server', () => {
        const local = <TitleBarPath database="/data/tenant/archive" />;
        database.activeCapabilities = {file_based: false};
        const {rerender} = render(local);
        expect(screen.getByText('/data/tenant/archive')).toBeInTheDocument();
        database.activeCapabilities = {folder_based: true};
        rerender(<TitleBarPath database="/data/tenant/archive" className="folder" />);
        expect(screen.getByText('archive')).toBeInTheDocument();
    });

    it('shows only the chosen parts, always from the connection down', () => {
        titleBar.items = ['table', 'database'];
        render(path);
        expect(screen.getByText('shop › orders')).toBeInTheDocument();
    });
});

describe('ActiveTabPath', () => {
    beforeEach(() => {
        editor.activeTab = {type: 'table', activeTable: 'orders'};
        Object.assign(database, {
            activeCapabilities: {schemas: false, file_based: true},
            activeConnectionName: 'Local',
            activeDatabaseName: '/data/shop.db',
            activeSchema: null,
            selectedDatabases: [],
        });
    });

    it('follows the active tab and shortens a database file to its name', () => {
        const {rerender} = render(<ActiveTabPath />);
        expect(screen.getByText('Local › shop.db › orders')).toBeInTheDocument();
        editor.activeTab = {type: 'console', activeTable: 'orders'};
        rerender(<ActiveTabPath className="other-tab" />);
        expect(screen.getByText('Local › shop.db')).toBeInTheDocument();
    });

    it('shows the schema of the tab, else the active one, where the driver has schemas', () => {
        Object.assign(database, {
            activeCapabilities: {schemas: true},
            activeDatabaseName: 'shop',
            activeSchema: 'public',
        });
        const {rerender} = render(<ActiveTabPath />);
        expect(screen.getByText('Local › shop › public › orders')).toBeInTheDocument();
        editor.activeTab = {type: 'table', activeTable: 'orders', schema: 'audit'};
        rerender(<ActiveTabPath className="other-tab" />);
        expect(screen.getByText('Local › shop › audit › orders')).toBeInTheDocument();
    });

    it('leaves the connection to a split pane header that names it already', () => {
        render(<ActiveTabPath showConnection={false} />);
        expect(screen.getByText('shop.db › orders')).toBeInTheDocument();
    });
});

describe('TitleBarBrand', () => {
    it('can show the logo alone or nothing', () => {
        const {rerender, container} = render(<TitleBarBrand />);
        expect(screen.getByText('tabularis')).toBeInTheDocument();
        rerender(<TitleBarBrand showName={false} />);
        expect(screen.queryByText('tabularis')).toBeNull();
        expect(container.querySelector('img')).not.toBeNull();
        titleBar.items = ['connection'];
        rerender(<TitleBarBrand />);
        expect(container).toBeEmptyDOMElement();
    });
});
