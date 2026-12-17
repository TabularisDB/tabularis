import {afterEach, describe, it, expect, vi} from 'vitest';
import {chooseOption} from '../../support/select';
import {fireEvent, render, screen, within} from '@testing-library/react';
import {ResultMap, type ResultMapProps} from '@/components/ui/ResultMap';
import type {QueryResult} from '@/types/editor';

vi.mock('react-i18next', () => ({
    useTranslation: () => ({
        t: (key: string, options?: Record<string, unknown>) =>
            options ? `${key} ${JSON.stringify(options)}` : key,
        i18n: {language: 'en'},
    }),
}));

vi.mock('@/hooks/useTheme', () => ({
    useTheme: () => ({
        currentTheme: {
            colors: {
                bg: {base: '#000', elevated: '#111'},
                surface: {tertiary: '#222'},
                border: {default: '#333'},
                text: {primary: '#fff'},
                accent: {primary: '#08f'},
            },
        },
    }),
}));

const settings = vi.hoisted(() => ({current: {} as Record<string, unknown>}));
vi.mock('@/hooks/useSettings', () => ({useSettings: () => ({settings: settings.current})}));

const result = (columns: string[], rows: unknown[][], extra: Partial<QueryResult> = {}) =>
    ({columns, rows, affected_rows: 0, ...extra}) as QueryResult;

const warehouses = result(
    ['id', 'name', 'lat', 'lng'],
    [
        [1, 'North', 59.9, 10.7],
        [2, 'South', -33.9, 18.4],
        [3, 'Twin A', 35.7, 139.7],
        [4, 'Twin B', 35.7, 139.7],
        [5, 'Null Island', 0, 0],
        [6, 'Blank', null, 5],
        [7, 'Swapped', 139.7, 35.7],
    ],
);

const renderMap = (props: Partial<ResultMapProps> = {}) => {
    const onShowRow = vi.fn();
    const onColumnsChange = vi.fn();
    const utils = render(
        <ResultMap
            result={warehouses}
            columns={null}
            onColumnsChange={onColumnsChange}
            onShowRow={onShowRow}
            {...props}
        />,
    );
    const map = () => screen.getByRole('application');
    return {...utils, onShowRow, onColumnsChange, map};
};

afterEach(() => {
    settings.current = {};
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

/** Gives the map stage a size, reported the way a ResizeObserver would. */
function stubStage(width: number, height: number) {
    vi.stubGlobal(
        'ResizeObserver',
        class {
            constructor(private callback: () => void) {}
            observe() {
                this.callback();
            }
            unobserve() {}
            disconnect() {}
        },
    );
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(width);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(height);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
        left: 0,
        top: 0,
        width,
        height,
    } as DOMRect);
}

/** The drawn window, read back from the SVG. */
function drawnView() {
    const [x, y, width, height] = document
        .querySelector('svg[viewBox]')!
        .getAttribute('viewBox')!
        .split(' ')
        .map(Number);
    return {x, y, width, height};
}

describe('ResultMap', () => {
    it('plots the rows with valid coordinates and reports what it skipped', () => {
        renderMap();
        const scope = screen.getByTestId('map-scope').textContent ?? '';
        expect(scope).toContain('"plotted":"5"');
        expect(scope).toContain('"loaded":"7"');
        expect(scope).toContain('editor.resultMap.skipped {"count":"2"}');
        expect(scope).toContain('"blank":1,"notNumber":0,"outOfRange":1');
        expect(document.querySelectorAll('svg circle').length).toBeGreaterThanOrEqual(4);
    });

    it('names the map as one keyboard widget', () => {
        const {map} = renderMap();
        expect(map()).toHaveAttribute('tabindex', '0');
        expect(map().getAttribute('aria-label')).toContain('editor.resultMap.label');
        expect(
            document.getElementById(map().getAttribute('aria-describedby')!.split(' ')[0]),
        ).toHaveTextContent('editor.resultMap.hint');
    });

    it('walks the locations with the arrow keys and announces each one', () => {
        const {map} = renderMap();
        expect(screen.getByText('editor.resultMap.selectHint')).toBeInTheDocument();
        fireEvent.keyDown(map(), {key: 'ArrowRight'});
        // markers run west to east, so the first is the south-west one
        const live = document.querySelector('[aria-live="polite"]')!;
        expect(live.textContent).toContain('"index":1');
        expect(live.textContent).toContain('"total":4');
        fireEvent.keyDown(map(), {key: 'End'});
        expect(live.textContent).toContain('"index":4');
        fireEvent.keyDown(map(), {key: 'ArrowRight'});
        expect(live.textContent).toContain('"index":1');
        fireEvent.keyDown(map(), {key: 'Escape'});
        expect(screen.getByText('editor.resultMap.selectHint')).toBeInTheDocument();
    });

    it('lists every row at a shared location and opens the source row', () => {
        const {map, onShowRow} = renderMap();
        fireEvent.keyDown(map(), {key: 'End'});
        const buttons = screen.getAllByRole('button', {name: /editor.resultMap.showRow/});
        expect(buttons).toHaveLength(2);
        expect(buttons.map((b) => b.textContent)).toEqual([
            'editor.resultMap.showRow {"row":3}',
            'editor.resultMap.showRow {"row":4}',
        ]);
        fireEvent.click(buttons[1]);
        expect(onShowRow).toHaveBeenCalledWith(3);
    });

    it('moves focus from the map to the rows with Enter', () => {
        const {map} = renderMap();
        map().focus();
        fireEvent.keyDown(map(), {key: 'Enter'});
        expect(document.activeElement).toBe(map());
        fireEvent.keyDown(map(), {key: 'ArrowRight'});
        fireEvent.keyDown(map(), {key: 'Enter'});
        expect(document.activeElement?.textContent).toContain('editor.resultMap.showRow');
    });

    it('zooms and fits from the keyboard and the buttons', () => {
        const {map} = renderMap();
        const level = () =>
            document.querySelector('.tabular-nums.pointer-events-none')!.textContent;
        const before = level();
        fireEvent.keyDown(map(), {key: '+'});
        expect(level()).not.toBe(before);
        fireEvent.keyDown(map(), {key: '0'});
        expect(level()).toBe(before);
        fireEvent.click(screen.getByRole('button', {name: 'editor.resultMap.zoomIn'}));
        expect(level()).not.toBe(before);
        fireEvent.click(screen.getByRole('button', {name: 'editor.resultMap.fit'}));
        expect(level()).toBe(before);
    });

    it('lets the user fix a swapped pair from the pickers', () => {
        const {onColumnsChange} = renderMap();
        chooseOption(screen.getByRole('button', {name: 'editor.resultMap.latitude'}), 'lng');
        expect(onColumnsChange).toHaveBeenCalledWith({
            lat: 3,
            lon: 2,
            latName: 'lng',
            lonName: 'lat',
        });
    });

    it('keeps a stored pair by name when a rerun moves its columns, and guesses when they are gone', () => {
        const picked = {lat: 0, lon: 1, latName: 'a', lonName: 'b'};
        const rerun = (columns: string[], row: number[]) => (
            <ResultMap
                result={result(columns, [row])}
                columns={picked}
                onColumnsChange={vi.fn()}
                onShowRow={vi.fn()}
            />
        );
        const {rerender} = renderMap({
            result: result(['a', 'b', 'c'], [[1, 2, 3]]),
            columns: picked,
        });
        rerender(rerun(['c', 'a', 'b'], [3, 1, 2]));
        expect(screen.getByRole('button', {name: 'editor.resultMap.latitude'})).toHaveTextContent(
            /^a$/,
        );
        expect(screen.getByRole('button', {name: 'editor.resultMap.longitude'})).toHaveTextContent(
            /^b$/,
        );
        rerender(rerun(['id', 'price', 'qty', 'lat', 'lon'], [1, 2, 3, 10, 20]));
        expect(screen.getByRole('button', {name: 'editor.resultMap.latitude'})).toHaveTextContent(
            /^lat$/,
        );
        expect(screen.getByRole('button', {name: 'editor.resultMap.longitude'})).toHaveTextContent(
            /^lon$/,
        );
    });

    it('shows the pair it plots when a stored column became masked', () => {
        settings.current = {columnMaskingEnabled: true, columnMaskingPatterns: ['customLat']};
        renderMap({
            result: result(['customLat', 'customLon', 'lat', 'lon'], [[1, 2, 10, 20]]),
            columns: {lat: 0, lon: 1},
        });
        expect(screen.getByRole('button', {name: 'editor.resultMap.latitude'})).toHaveTextContent(
            /^lat$/,
        );
        expect(screen.getByRole('button', {name: 'editor.resultMap.longitude'})).toHaveTextContent(
            /^lon$/,
        );
    });

    it('keeps a column with one bad value and counts that row as skipped', () => {
        renderMap({
            result: result(
                ['lat', 'lon'],
                [
                    [10, 20],
                    ['bad', 30],
                ],
            ),
        });
        const scope = screen.getByTestId('map-scope').textContent ?? '';
        expect(scope).toContain('"plotted":"1"');
        expect(scope).toContain('"notNumber":1');
    });

    it('fits every point in a square pane', () => {
        stubStage(500, 500);
        const {map} = renderMap();
        fireEvent.keyDown(map(), {key: '+'});
        fireEvent.keyDown(map(), {key: '0'});
        const view = drawnView();
        for (const [, , lat, lon] of warehouses.rows as number[][]) {
            if (typeof lat !== 'number' || Math.abs(lat) > 90 || Math.abs(lon) > 180) continue;
            expect(lon + 180).toBeGreaterThanOrEqual(view.x);
            expect(lon + 180).toBeLessThanOrEqual(view.x + view.width);
            expect(90 - lat).toBeGreaterThanOrEqual(view.y);
            expect(90 - lat).toBeLessThanOrEqual(view.y + view.height);
        }
    });

    it('keeps the place under the cursor still when zooming a letterboxed map', () => {
        stubStage(1000, 250);
        const {map} = renderMap();
        const worldUnderCursor = (clientX: number) => {
            const view = drawnView();
            const scale = Math.min(1000 / view.width, 250 / view.height);
            return view.x + (clientX - (1000 - view.width * scale) / 2) / scale;
        };
        const before = worldUnderCursor(400);
        fireEvent.wheel(map(), {deltaY: -100, clientX: 400, clientY: 125});
        expect(drawnView().width).toBeLessThan(360);
        expect(worldUnderCursor(400)).toBeCloseTo(before, 6);
    });

    it('keeps pan and zoom until the plotted points change', () => {
        const {map, rerender} = renderMap();
        fireEvent.keyDown(map(), {key: '+'});
        const zoomed = drawnView();
        const props = {columns: null, onColumnsChange: vi.fn(), onShowRow: vi.fn()};
        rerender(<ResultMap result={warehouses} {...props} />);
        expect(drawnView()).toEqual(zoomed);
        rerender(
            <ResultMap result={{...warehouses, rows: warehouses.rows.slice(0, 2)}} {...props} />,
        );
        expect(drawnView()).not.toEqual(zoomed);
    });

    it('plots the stored pair instead of the guess', () => {
        renderMap({columns: {lat: 3, lon: 2}});
        const scope = screen.getByTestId('map-scope').textContent ?? '';
        // lng as latitude is out of range for 139.7 and 18.4 is fine: most rows are skipped
        expect(scope).toContain('"outOfRange"');
        expect(scope).not.toContain('"plotted":"5"');
    });

    it('asks for the columns when none is named like a coordinate', () => {
        renderMap({result: result(['a', 'b'], [[1, 2]])});
        expect(screen.getByText('editor.resultMap.emptyPickTitle')).toBeInTheDocument();
        expect(screen.getByRole('button', {name: 'editor.resultMap.latitude'})).toHaveTextContent(
            'editor.resultMap.pickColumn',
        );
    });

    it('explains a result without two numeric columns', () => {
        renderMap({result: result(['name', 'lat'], [['a', 1]])});
        expect(screen.getByText('editor.resultMap.emptyNoColumnsTitle')).toBeInTheDocument();
        expect(screen.queryByRole('application')).not.toBeInTheDocument();
    });

    it('handles an empty valid set and an empty result', () => {
        const {unmount} = renderMap({
            result: result(
                ['lat', 'lon'],
                [
                    [null, null],
                    [200, 5],
                ],
            ),
        });
        expect(screen.getByText('editor.resultMap.emptyNoPointsTitle')).toBeInTheDocument();
        expect(screen.queryByRole('application')).not.toBeInTheDocument();
        unmount();
        renderMap({result: result(['lat', 'lon'], [])});
        expect(screen.getByText('editor.resultMap.emptyNoRowsTitle')).toBeInTheDocument();
    });

    it('never plots a masked coordinate column and says why', () => {
        settings.current = {
            columnMaskingEnabled: true,
            columnMaskingPatterns: ['lng'],
        };
        renderMap({result: result(['lat', 'lng'], [[10, 20]])});
        expect(screen.getByText('editor.resultMap.emptyMaskedTitle')).toBeInTheDocument();
        expect(screen.queryByRole('application')).not.toBeInTheDocument();
    });

    it('does not preview masked columns next to a row', () => {
        settings.current = {columnMaskingEnabled: true, columnMaskingPatterns: ['secret']};
        const {map} = renderMap({
            result: result(['lat', 'lon', 'secret', 'city'], [[10, 20, 'hunter2', 'Oslo']]),
        });
        fireEvent.keyDown(map(), {key: 'ArrowRight'});
        expect(document.body.textContent).toContain('Oslo');
        expect(document.body.textContent).not.toContain('hunter2');
    });

    it('discloses a row cap and rows that were not loaded', () => {
        const rows = Array.from({length: 2001}, (_, i) => [(i % 80) - 40, (i % 300) - 150]);
        renderMap({
            result: result(['lat', 'lon'], rows, {
                pagination: {has_more: true},
            } as Partial<QueryResult>),
        });
        const scope = screen.getByTestId('map-scope').textContent ?? '';
        expect(scope).toContain('editor.resultMap.scopeCapped {"max":"2,000"}');
        expect(scope).toContain('editor.resultMap.scopeMore');
    });

    it('opens and works with no network access and no writes', () => {
        const fetchSpy = vi.fn();
        const xhrOpen = vi.spyOn(XMLHttpRequest.prototype, 'open');
        const beacon = vi.fn();
        vi.stubGlobal('fetch', fetchSpy);
        vi.stubGlobal('navigator', {...navigator, sendBeacon: beacon});
        const WS = vi.fn();
        vi.stubGlobal('WebSocket', WS);
        const {map, onShowRow, onColumnsChange} = renderMap();
        for (const key of ['ArrowRight', 'ArrowRight', 'End', '+', '-', '0', 'Escape']) {
            fireEvent.keyDown(map(), {key});
        }
        fireEvent.wheel(map(), {deltaY: -100});
        fireEvent.pointerDown(map(), {clientX: 10, clientY: 10});
        fireEvent.pointerUp(map(), {clientX: 10, clientY: 10});
        chooseOption(screen.getByRole('button', {name: 'editor.resultMap.latitude'}), 'lng');
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(xhrOpen).not.toHaveBeenCalled();
        expect(beacon).not.toHaveBeenCalled();
        expect(WS).not.toHaveBeenCalled();
        expect(onShowRow).not.toHaveBeenCalled();
        // The only thing it hands back is a column choice, kept in memory by the caller.
        expect(onColumnsChange).toHaveBeenCalledTimes(1);
        vi.unstubAllGlobals();
    });

    it('draws the land from the bundled outline, with no image or link to load', () => {
        renderMap();
        const land = document.querySelector('svg path')!;
        expect(land.getAttribute('d')!.length).toBeGreaterThan(10000);
        expect(document.querySelector('svg image, svg use, img, link')).toBeNull();
    });

    it('keeps the map in a busy state while a refresh runs', () => {
        const {container} = renderMap({isRefreshing: true});
        expect(container.firstElementChild).toHaveAttribute('aria-busy', 'true');
        expect(within(container).getByRole('application')).toBeInTheDocument();
    });
});
