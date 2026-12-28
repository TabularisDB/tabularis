import {describe, it, expect} from 'vitest';
import type {QueryResult} from '@/types/editor';
import {
    MAX_MAP_ROWS,
    WORLD_VIEW,
    buildResultMap,
    clampMapView,
    countSkipped,
    fitMapView,
    getCoordinateColumns,
    remapMapColumns,
    nameMapColumns,
    guessMapColumns,
    isCoordinateName,
    isPointInView,
    isValidMapColumns,
    mapZoomLevel,
    nearestMapPoint,
    panMapView,
    parseCoordinate,
    revealPoint,
    setMapColumn,
    stepMapPoint,
    zoomMapView,
} from '@/utils/resultMap';

const result = (columns: string[], rows: unknown[][], extra: Partial<QueryResult> = {}) =>
    ({columns, rows, affected_rows: 0, ...extra}) as QueryResult;

describe('resultMap', () => {
    describe('parseCoordinate', () => {
        it('accepts zero on either axis', () => {
            expect(parseCoordinate(0, 0)).toEqual({ok: true, lat: 0, lon: 0});
            expect(parseCoordinate('0', '12.5')).toEqual({ok: true, lat: 0, lon: 12.5});
            expect(parseCoordinate(51.5, 0)).toEqual({ok: true, lat: 51.5, lon: 0});
        });

        it('accepts the exact bounds', () => {
            expect(parseCoordinate(90, 180).ok).toBe(true);
            expect(parseCoordinate(-90, -180).ok).toBe(true);
        });

        it('skips blank cells instead of reading them as zero', () => {
            for (const blank of [null, undefined, '', '   ']) {
                expect(parseCoordinate(blank, 10)).toEqual({ok: false, reason: 'blank'});
                expect(parseCoordinate(10, blank)).toEqual({ok: false, reason: 'blank'});
            }
        });

        it('skips values that are not plain numbers', () => {
            for (const bad of ['abc', true, false, NaN, Infinity, {}, '1,5', '12 N']) {
                expect(parseCoordinate(bad, 10)).toEqual({ok: false, reason: 'notNumber'});
            }
        });

        it('skips values outside the latitude and longitude ranges', () => {
            expect(parseCoordinate(90.0001, 0)).toEqual({ok: false, reason: 'outOfRange'});
            expect(parseCoordinate(-91, 0)).toEqual({ok: false, reason: 'outOfRange'});
            expect(parseCoordinate(0, 180.5)).toEqual({ok: false, reason: 'outOfRange'});
            expect(parseCoordinate(0, -181)).toEqual({ok: false, reason: 'outOfRange'});
            // a longitude typed into the latitude column
            expect(parseCoordinate(139.7, 35.7)).toEqual({ok: false, reason: 'outOfRange'});
        });

        it('reads decimal strings and bigints', () => {
            expect(parseCoordinate('45.25', '-122.5')).toEqual({ok: true, lat: 45.25, lon: -122.5});
            expect(parseCoordinate(BigInt(10), BigInt(20))).toEqual({ok: true, lat: 10, lon: 20});
        });
    });

    describe('columns', () => {
        const r = result(
            ['id', 'name', 'lat', 'lng', 'note'],
            [
                [1, 'a', 10, 20, 'x'],
                [2, 'b', 11, 21, null],
            ],
        );

        it('offers only numeric columns, never masked ones', () => {
            expect(getCoordinateColumns(r, new Set())).toEqual([0, 2, 3]);
            expect(getCoordinateColumns(r, new Set([3]))).toEqual([0, 2]);
        });

        it('keeps a column with a few bad values, not a text column with a few numbers', () => {
            const mixed = result(
                ['lat', 'lon', 'city'],
                [
                    [10, 20, 'Oslo'],
                    ['bad', 30, '12'],
                    [11, 31, 'Lima'],
                ],
            );
            expect(getCoordinateColumns(mixed, new Set())).toEqual([0, 1]);
        });

        it('follows the picked columns by name when a rerun moves them', () => {
            const picked = nameMapColumns({lat: 0, lon: 1}, ['y_coord', 'x_coord', 'c']);
            expect(picked).toEqual({lat: 0, lon: 1, columns: ['y_coord', 'x_coord', 'c']});
            expect(remapMapColumns(picked, ['y_coord', 'x_coord', 'z'])).toBe(picked);
            expect(remapMapColumns(picked, ['id', 'x_coord', 'name', 'y_coord'])).toEqual({
                ...picked,
                lat: 3,
                lon: 1,
            });
            expect(remapMapColumns(picked, ['id', 'price', 'qty', 'lat', 'lon'])).toBeNull();
            expect(remapMapColumns({lat: 0, lon: 1}, ['c', 'a', 'b'])).toEqual({lat: 0, lon: 1});
            const half = nameMapColumns({lat: 0, lon: -1}, ['a']);
            expect(remapMapColumns(half, ['b', 'a'])).toEqual({...half, lat: 1});
        });

        it('keeps the picked copy of a repeated column name when a rerun moves it', () => {
            const picked = nameMapColumns({lat: 1, lon: 2}, ['lat', 'lat', 'lon']);
            expect(remapMapColumns(picked, ['id', 'lat', 'lat', 'lon'])).toEqual({
                ...picked,
                lat: 2,
                lon: 3,
            });
            expect(remapMapColumns(picked, ['lat', 'lon'])).toBeNull();
        });

        it('ignores a column with no values', () => {
            expect(getCoordinateColumns(result(['a', 'b'], [[null, 1]]), new Set())).toEqual([1]);
        });

        it('guesses the pair by name', () => {
            expect(guessMapColumns(r.columns, [0, 2, 3])).toEqual({lat: 2, lon: 3});
            expect(guessMapColumns(['Latitude', 'Longitude'], [0, 1])).toEqual({lat: 0, lon: 1});
            expect(guessMapColumns(['p.lon', 'p.lat'], [0, 1])).toEqual({lat: 1, lon: 0});
            expect(guessMapColumns(['x', 'y'], [0, 1])).toEqual({lat: 1, lon: 0});
        });

        it('prefers explicit names over x and y, and takes x and y only as whole names', () => {
            expect(guessMapColumns(['x', 'y', 'lat', 'lon'], [0, 1, 2, 3])).toEqual({
                lat: 2,
                lon: 3,
            });
            expect(guessMapColumns(['offset_x', 'mouse_y'], [0, 1])).toBeNull();
        });

        it('does not guess when a name is missing', () => {
            expect(guessMapColumns(['a', 'b'], [0, 1])).toBeNull();
            expect(guessMapColumns(['lat', 'b'], [0, 1])).toBeNull();
        });

        it('checks a stored pair against the columns that can be plotted', () => {
            expect(isValidMapColumns({lat: 2, lon: 3}, [2, 3])).toBe(true);
            expect(isValidMapColumns({lat: 2, lon: 2}, [2, 3])).toBe(false);
            expect(isValidMapColumns({lat: 2, lon: 9}, [2, 3])).toBe(false);
            expect(isValidMapColumns(null, [2, 3])).toBe(false);
        });

        it('swaps the pair when the other axis column is picked', () => {
            expect(setMapColumn({lat: 2, lon: 3}, 'lat', 3)).toEqual({lat: 3, lon: 2});
            expect(setMapColumn({lat: 2, lon: 3}, 'lon', 5)).toEqual({lat: 2, lon: 5});
            expect(setMapColumn(null, 'lat', 4)).toEqual({lat: 4, lon: -1});
        });

        it('recognises plain coordinate names', () => {
            expect(isCoordinateName('Latitude')).toBe(true);
            expect(isCoordinateName('t.lng')).toBe(true);
            expect(isCoordinateName('x')).toBe(false);
            expect(isCoordinateName('name')).toBe(false);
        });
    });

    describe('buildResultMap', () => {
        const columns = {lat: 0, lon: 1};

        it('plots valid rows and counts every skipped one by reason', () => {
            const data = buildResultMap(
                result(
                    ['lat', 'lon'],
                    [
                        [10, 20],
                        [null, 5],
                        ['x', 5],
                        [95, 5],
                        [0, 0],
                        [-10, ''],
                    ],
                ),
                columns,
            );
            expect(data.plotted).toBe(2);
            expect(data.skipped).toEqual({blank: 2, notNumber: 1, outOfRange: 1});
            expect(countSkipped(data)).toBe(4);
            expect(data.points.map((p) => [p.lat, p.lon])).toEqual([
                [0, 0],
                [10, 20],
            ]);
        });

        it('keeps zero coordinates', () => {
            const data = buildResultMap(result(['lat', 'lon'], [[0, 0]]), columns);
            expect(data.points).toHaveLength(1);
            expect(data.points[0]).toMatchObject({x: 180, y: 90});
        });

        it('keeps duplicate coordinates as one marker that lists every row', () => {
            const data = buildResultMap(
                result(
                    ['lat', 'lon'],
                    [
                        [10, 20],
                        [11, 21],
                        [10, 20],
                        ['10.0', '20'],
                    ],
                ),
                columns,
            );
            expect(data.plotted).toBe(4);
            expect(data.points).toHaveLength(2);
            expect(data.points.find((p) => p.lat === 10)?.rows).toEqual([0, 2, 3]);
        });

        it('treats -0 and 0 as one place', () => {
            const data = buildResultMap(
                result(
                    ['lat', 'lon'],
                    [
                        [0, 0],
                        [-0, -0],
                    ],
                ),
                columns,
            );
            expect(data.points).toHaveLength(1);
        });

        it('orders markers west to east, then north to south', () => {
            const data = buildResultMap(
                result(
                    ['lat', 'lon'],
                    [
                        [0, 50],
                        [10, -20],
                        [-10, -20],
                    ],
                ),
                columns,
            );
            expect(data.points.map((p) => [p.lat, p.lon])).toEqual([
                [10, -20],
                [-10, -20],
                [0, 50],
            ]);
        });

        it('discloses a row cap and checks only the capped rows', () => {
            const rows = Array.from({length: 7}, (_, i) => [i, i]);
            const data = buildResultMap(result(['lat', 'lon'], rows), columns, 5);
            expect(data).toMatchObject({examined: 5, loaded: 7, capped: true, plotted: 5});
            expect(MAX_MAP_ROWS).toBeGreaterThan(5);
        });

        it('discloses rows the server has but were not loaded', () => {
            const data = buildResultMap(
                result(['lat', 'lon'], [[1, 1]], {
                    pagination: {has_more: true},
                } as Partial<QueryResult>),
                columns,
            );
            expect(data.hasMore).toBe(true);
            expect(data.capped).toBe(false);
        });

        it('discloses the earlier pages when the last page is loaded', () => {
            const data = buildResultMap(
                result(['lat', 'lon'], [[1, 1]], {
                    pagination: {page: 2, page_size: 1, total_rows: 2, has_more: false},
                }),
                columns,
            );
            expect(data.hasMore).toBe(true);
        });

        it('handles a result with no valid coordinates', () => {
            const data = buildResultMap(result(['lat', 'lon'], [[null, null]]), columns);
            expect(data.points).toEqual([]);
            expect(data.plotted).toBe(0);
        });
    });

    describe('view', () => {
        const point = (lat: number, lon: number) => ({
            lat,
            lon,
            rows: [0],
            x: lon + 180,
            y: 90 - lat,
        });

        it('fits the world when there are no points', () => {
            expect(fitMapView([])).toEqual(WORLD_VIEW);
        });

        it('fits every point with the world aspect ratio', () => {
            const points = [point(10, 20), point(-20, 60)];
            const view = fitMapView(points);
            for (const p of points) expect(isPointInView(p, view)).toBe(true);
            expect(view.width / view.height).toBeCloseTo(2, 5);
        });

        it('shows land around a single point', () => {
            const view = fitMapView([point(48.85, 2.35)]);
            expect(view.width).toBeGreaterThanOrEqual(20);
            expect(isPointInView(point(48.85, 2.35), view)).toBe(true);
        });

        it('keeps the window inside the world', () => {
            expect(clampMapView({x: -50, y: -50, width: 1000, height: 1000})).toEqual(WORLD_VIEW);
            const edge = clampMapView({x: 400, y: 200, width: 40, height: 20});
            expect(edge.x + edge.width).toBeLessThanOrEqual(360);
            expect(edge.y + edge.height).toBeLessThanOrEqual(180);
        });

        it('zooms about a fixed point and reports the level', () => {
            const zoomed = zoomMapView(WORLD_VIEW, 2, 0.5, 0.5);
            expect(zoomed).toEqual({x: 90, y: 45, width: 180, height: 90});
            expect(mapZoomLevel(zoomed)).toBe(2);
            expect(zoomMapView(WORLD_VIEW, 0.5)).toEqual(WORLD_VIEW);
            expect(mapZoomLevel(zoomMapView(WORLD_VIEW, 1e9))).toBeLessThanOrEqual(720);
        });

        it('stays in place when it is already at the closest zoom', () => {
            const closest = zoomMapView({x: 90, y: 45, width: 180, height: 90}, 1e9);
            const again = zoomMapView(closest, 1.5);
            expect(again.x).toBeCloseTo(closest.x, 9);
            expect(again.y).toBeCloseTo(closest.y, 9);
        });

        it('pans by a fraction of the window and not past the edge', () => {
            const view = {x: 90, y: 45, width: 180, height: 90};
            expect(panMapView(view, 0.5, 0)).toEqual({...view, x: 180});
            expect(panMapView(view, 10, 0).x).toBe(180);
        });

        it('brings an off-screen point back into view', () => {
            const view = {x: 0, y: 0, width: 40, height: 20};
            const far = point(-60, 100);
            expect(isPointInView(far, view)).toBe(false);
            expect(isPointInView(far, revealPoint(view, far))).toBe(true);
            expect(revealPoint(view, point(80, -170))).toBe(view);
        });

        it('finds the marker under a click within the radius', () => {
            const points = [point(0, 0), point(0, 10)];
            expect(nearestMapPoint(points, 180.2, 90, 1)).toBe(0);
            expect(nearestMapPoint(points, 189.8, 90.1, 1)).toBe(1);
            expect(nearestMapPoint(points, 185, 90, 1)).toBeNull();
        });
    });

    describe('stepMapPoint', () => {
        it('walks the markers and wraps', () => {
            expect(stepMapPoint(3, null, 'next')).toBe(0);
            expect(stepMapPoint(3, null, 'previous')).toBe(2);
            expect(stepMapPoint(3, 2, 'next')).toBe(0);
            expect(stepMapPoint(3, 0, 'previous')).toBe(2);
            expect(stepMapPoint(3, 1, 'first')).toBe(0);
            expect(stepMapPoint(3, 1, 'last')).toBe(2);
            expect(stepMapPoint(0, null, 'next')).toBeNull();
        });
    });
});
