import {describe, expect, it, vi} from 'vitest';
import {
    MIN_SHAPE_SPAN,
    fitMapView,
    isPointInView,
    nearestMapPoint,
    remapMapColumns,
    revealPoint,
    zoomMapView,
} from '@/utils/resultMap';
import {buildGeometryMap, getGeometryColumns, parseMapGeometry} from '@/utils/resultMapGeometry';
import type {QueryResult} from '@/types/editor';

const HOLE = 'POLYGON((0 0,10 0,10 10,0 10,0 0),(2 2,4 2,4 4,2 4,2 2))';
// SELECT ST_GeomFromText('POINT(10 50)', 4326) and the like, as MariaDB 10.11 returns them.
const MYSQL_4326 = '0xE6100000010100000000000000000024400000000000004940';
const MYSQL_0 = '0x00000000010100000000000000000024400000000000004940';
const MYSQL_3857 = '0x110F00000101000000000000000000F03F0000000000000040';

const column = (...values: unknown[]) =>
    ({columns: ['shape'], rows: values.map((v) => [v]), affected_rows: 0}) as QueryResult;
const build = (...values: unknown[]) => buildGeometryMap(column(...values), 0, true);
const reasonOf = (value: unknown) => {
    const parsed = parseMapGeometry(value);
    return parsed.ok ? 'ok' : parsed.reason;
};

describe('parseMapGeometry', () => {
    it('reads the three types from WKT, longitude first', () => {
        expect(parseMapGeometry('POINT(12.5 -41.9)')).toEqual({
            ok: true,
            kind: 'Point',
            lines: [[[12.5, -41.9]]],
            reference: 'unknown',
        });
        expect(parseMapGeometry(' SRID=4326; linestring z (0 0 5,\n 1e1 .5 6) ')).toEqual({
            ok: true,
            kind: 'LineString',
            lines: [
                [
                    [0, 0, 5],
                    [10, 0.5, 6],
                ],
            ],
            reference: 'wgs84',
        });
        const polygon = parseMapGeometry(HOLE);
        expect(polygon.ok && polygon.lines.map((ring) => ring.length)).toEqual([5, 5]);
    });

    it('reads GeoJSON from text and from a JSON column', () => {
        const line = {
            type: 'LineString',
            coordinates: [
                [1, 2],
                [3, 4],
            ],
        };
        const expected = {
            ok: true,
            kind: 'LineString',
            lines: [line.coordinates],
            reference: 'wgs84',
        };
        expect(parseMapGeometry(line)).toEqual(expected);
        expect(parseMapGeometry(JSON.stringify(line))).toEqual(expected);
    });

    it('takes the reference system from the value', () => {
        const point = {type: 'Point', coordinates: [1, 2]};
        const named = (name: unknown) => ({...point, crs: {type: 'name', properties: {name}}});
        const referenceOf = (value: unknown) => {
            const parsed = parseMapGeometry(value);
            return parsed.ok && parsed.reference;
        };
        expect(referenceOf('SRID=0;POINT(1 2)')).toBe('unknown');
        expect(referenceOf('SRID=3857;POINT(1 2)')).toBe('SRID 3857');
        expect(referenceOf(MYSQL_4326)).toBe('wgs84');
        expect(referenceOf(MYSQL_0)).toBe('unknown');
        expect(referenceOf(MYSQL_3857)).toBe('SRID 3857');
        expect(referenceOf(named('urn:ogc:def:crs:OGC:1.3:CRS84'))).toBe('wgs84');
        expect(referenceOf(named('urn:ogc:def:crs:EPSG::4326'))).toBe('wgs84');
        expect(referenceOf(named('EPSG:3857'))).toBe('SRID 3857');
        expect(referenceOf(named('local grid'))).toBe('local grid');
        expect(referenceOf({...point, crs: null})).toBe('unknown');
    });

    it.each([
        ['an unclosed ring', 'POLYGON((0 0,1 0,1 1,0 1))'],
        ['a ring with too few corners', 'POLYGON((0 0,1 1,0 0))'],
        ['a line with one position', 'LINESTRING(1 1)'],
        ['a point with two positions', 'POINT(1 1,2 2)'],
        ['a missing coordinate', 'POINT(1)'],
        ['a half-number', 'POINT(1abc 2)'],
        ['a value that is not finite', 'POINT(NaN 2)'],
        ['missing brackets', 'POLYGON((0 0,1 0'],
        ['text after the geometry', 'POINT(1 2) and more'],
        ['cut-off MySQL bytes', MYSQL_4326.slice(0, -4)],
        ['broken JSON', '{"type":"Point","coordinates":[1,'],
        ['text coordinates', {type: 'Point', coordinates: ['1', '2']}],
        ['no coordinates', {type: 'Point'}],
        ['another JSON value', {type: 'user', name: 'x'}],
        ['a number', 5],
    ])('refuses %s', (_, value) => {
        expect(reasonOf(value)).toBe('invalid');
    });

    it('tells empty and unsupported geometries from broken ones', () => {
        expect(reasonOf('POLYGON EMPTY')).toBe('empty');
        expect(reasonOf({type: 'LineString', coordinates: []})).toBe('empty');
        expect(reasonOf('MULTIPOINT((1 1),(2 2))')).toBe('unsupported');
        expect(reasonOf('GEOMETRYCOLLECTION(POINT(1 1))')).toBe('unsupported');
        expect(reasonOf({type: 'MultiPolygon', coordinates: []})).toBe('unsupported');
    });

    it('reads a polygon with many corners quickly', () => {
        const corners = Array.from({length: 40_000}, (_, i) => `${i / 1000} ${i % 80}`);
        const started = performance.now();
        expect(reasonOf(`POLYGON((${corners.join(',')},${corners[0]}))`)).toBe('ok');
        // Reading it with wkx takes far longer: it searches the rest of the text per corner.
        expect(performance.now() - started).toBeLessThan(1000);
    });
});

describe('getGeometryColumns', () => {
    it('goes by the values, keeps a column with some bad ones, and leaves out masked ones', () => {
        const result = {
            columns: ['wkt', 'json', 'mysql', 'multi', 'text', 'number', 'none', 'masked'],
            rows: [
                [
                    'POINT(1 2)',
                    '{"type":"Point","coordinates":[1,2]}',
                    MYSQL_0,
                    'MULTIPOINT(1 1)',
                    'Point of sale',
                    1,
                    null,
                    'POINT(1 2)',
                ],
                [
                    'oops',
                    {type: 'Point', coordinates: [1, 2]},
                    null,
                    null,
                    '{"type":"user"}',
                    2,
                    null,
                    'POINT(1 2)',
                ],
            ],
            affected_rows: 0,
        } as QueryResult;
        expect(getGeometryColumns(result, new Set([7]))).toEqual([0, 1, 2, 3]);
    });

    it('leaves out JSON that only has a geometry somewhere inside', () => {
        const point = '{"type":"Point","coordinates":[1,2]}';
        const offered = (value: string) => getGeometryColumns(column(value), new Set());
        expect(offered(`{"type":"Feature","geometry":${point}}`)).toEqual([]);
        expect(offered(`{"id":7,"place":${point}}`)).toEqual([]);
        // These are geometries, so the map says why it does not draw them.
        expect(offered(`{"type":"GeometryCollection","geometries":[${point}]}`)).toEqual([0]);
        expect(offered('{"type":"Point","coordinates":[1,')).toEqual([0]);
    });

    it('treats a JSON column like the same JSON as text', () => {
        const offered = (value: unknown) => getGeometryColumns(column(value), new Set());
        for (const [value, columns] of [
            [{type: 'GeometryCollection', geometries: []}, [0]],
            [{type: 'Point', coordinates: [1, 2]}, [0]],
            [{type: 'Point', label: 'no geometry'}, []],
            [{type: 'Feature', geometry: {type: 'Point', coordinates: [1, 2]}}, []],
        ]) {
            expect(offered(value)).toEqual(columns);
            expect(offered(JSON.stringify(value))).toEqual(columns);
        }
    });

    it('reads only so much text to judge a column', () => {
        const parse = vi.spyOn(JSON, 'parse');
        const text = 'x'.repeat(400_000);
        const feature = `{"type":"Feature","text":"${text}","geometry":{"type":"Point"}}`;
        const values = Array.from({length: 100}, () => feature);
        expect(getGeometryColumns(column(...values), new Set())).toEqual([]);
        expect(parse.mock.calls.length).toBeLessThan(10);
        parse.mockClear();
        // One value over the whole budget is offered, so that the map can say it is too large.
        const huge = `{"type":"Polygon","coordinates":[],"text":"${text.repeat(9)}"}`;
        expect(getGeometryColumns(column(huge), new Set())).toEqual([0]);
        const hugeFeature = feature.replace(text, text.repeat(9));
        expect(getGeometryColumns(column(hugeFeature), new Set())).toEqual([]);
        expect(parse).not.toHaveBeenCalled();
        parse.mockRestore();
    });

    it('is not slowed down by long runs of spaces or digits', () => {
        const spaces = ' '.repeat(100_000);
        const values = [`${spaces}x`, `POINT${spaces}x`, `POINT(${'1'.repeat(100_000)}x 2)`];
        const start = performance.now();
        expect(getGeometryColumns(column(...values), new Set())).toEqual([]);
        expect(values.map(reasonOf)).toEqual(['invalid', 'invalid', 'invalid']);
        expect(performance.now() - start).toBeLessThan(1000);
    });
});

describe('buildGeometryMap', () => {
    it('plots mixed types and counts every skipped row by reason', () => {
        const values = [
            'SRID=4326;POINT(5 5)',
            'SRID=4326;LINESTRING(0 0,1 1)',
            `SRID=4326;${HOLE}`,
            null,
            'nonsense',
            'POINT EMPTY',
            'MULTIPOINT(1 1)',
            MYSQL_3857,
            'SRID=4326;POINT(200 5)',
            'POINT(6 6)',
        ];
        const before = structuredClone(values);
        const data = buildGeometryMap(column(...values), 0, false);
        expect(data.plotted).toBe(3);
        expect(data.points.map((p) => p.shape?.kind ?? 'Point').sort()).toEqual([
            'LineString',
            'Point',
            'Polygon',
        ]);
        expect(data.skipped).toEqual({
            blank: 1,
            invalid: 1,
            empty: 1,
            unsupported: 1,
            otherReference: 1,
            outOfRange: 1,
            unconfirmed: 1,
            overLimit: 0,
        });
        expect(data.otherReferences).toEqual(['SRID 3857']);
        expect(values).toEqual(before);

        const confirmed = buildGeometryMap(column(...values), 0, true);
        expect(confirmed.plotted).toBe(4);
        expect(confirmed.unknownReference).toBe(1);
        expect(confirmed.skipped.otherReference).toBe(1);
    });

    it('keeps the hole in the path and in the picking', () => {
        const {points} = build(HOLE);
        expect(points[0].shape?.path).toBe(
            'M180 90L190 90L190 80L180 80L180 90ZM182 88L184 88L184 86L182 86L182 88Z',
        );
        expect(nearestMapPoint(points, 188, 82, 0.1)).toBe(0);
        expect(nearestMapPoint(points, 183, 87, 0.1)).toBeNull();
        // The hit area around an edge reaches outwards, not into the hole.
        expect(nearestMapPoint(points, 182.05, 87, 0.1)).toBeNull();
        expect(nearestMapPoint(points, 190.05, 85, 0.1)).toBe(0);
        expect(nearestMapPoint(points, 195, 85, 0.1)).toBeNull();
    });

    it('lists every row of identical shapes and keeps shapes apart that share a center', () => {
        const small = 'POLYGON((4 4,6 4,6 6,4 6,4 4))';
        const large = 'POLYGON((0 0,10 0,10 10,0 10,0 0))';
        const {points} = build(large, small, large, 'POINT(5 5)');
        expect(points.map((p) => [p.lon, p.lat])).toEqual([
            [5, 5],
            [5, 5],
            [5, 5],
        ]);
        expect(points.map((p) => p.rows)).toEqual([[0, 2], [1], [3]]);
        // On top of each other: the point, then the smaller polygon.
        expect(nearestMapPoint(points, 185, 85, 0.1)).toBe(2);
        expect(nearestMapPoint(points, 185.5, 85.5, 0.1)).toBe(1);
        expect(nearestMapPoint(points, 189, 81, 0.1)).toBe(0);
    });

    it('picks the smaller polygon by its area, without the holes', () => {
        const triangle = 'POLYGON((0 0,10 0,0 10,0 0))';
        const square = 'POLYGON((0 0,8 0,8 8,0 8,0 0))';
        const frame = 'POLYGON((0 0,9 0,9 9,0 9,0 0),(2 2,8 2,8 8,2 8,2 2))';
        const picked = (...values: string[]) => {
            const {points} = build(...values);
            return points[nearestMapPoint(points, 181, 89, 0.1) ?? -1]?.rows;
        };
        expect(picked(triangle, square)).toEqual([0]);
        expect(picked(square, triangle)).toEqual([1]);
        expect(picked(triangle, square, frame)).toEqual([2]);
    });

    it('drops whole shapes over the limit, and still draws what fits', () => {
        const result = column(HOLE, 'LINESTRING(0 0,1 1)', 'LINESTRING(0 0,2 2)');
        const data = buildGeometryMap(result, 0, true, 5);
        expect(data.points.map((p) => p.rows)).toEqual([[1], [2]]);
        expect(data.skipped.overLimit).toBe(1);
        // Identical shapes are drawn once, so they count once.
        const twins = buildGeometryMap(column(HOLE, HOLE, 'LINESTRING(0 0,1 1)'), 0, true, 10);
        expect(twins.points.map((p) => p.rows)).toEqual([[0, 1]]);
        expect(twins.skipped.overLimit).toBe(1);
        // Their text counts once too, and every copy keeps its own row and reason.
        const joined = column(...Array.from({length: 40}, (_, i) => (i % 2 ? HOLE : 'POINT(1')));
        const copies = buildGeometryMap(joined, 0, true, 10);
        expect(copies).toMatchObject({plotted: 20, unknownReference: 20});
        expect(copies.points.map((p) => p.rows.length)).toEqual([20]);
        expect(copies.skipped).toMatchObject({invalid: 20, overLimit: 0});
        // Oversized text is refused before it is parsed.
        const text = `POINT(1 2${' '.repeat(1000)})`;
        expect(buildGeometryMap(column(text), 0, true, 5).skipped.overLimit).toBe(1);
    });

    it('says when loaded rows were cut or more rows exist', () => {
        const many = column(...Array.from({length: 2001}, () => 'POINT(1 1)'));
        expect(buildGeometryMap(many, 0, true)).toMatchObject({capped: true, examined: 2000});
        expect(buildGeometryMap({...many, truncated: true}, 0, true).hasMore).toBe(true);
    });
});

describe('the view on shapes', () => {
    const zone = 'POLYGON((9 45,9.02 45,9.02 45.02,9 45.02,9 45))';

    it('fits the bounds of a small zone instead of a dot, also after zooming', () => {
        const {points} = build(zone);
        const view = fitMapView(points);
        expect(isPointInView(points[0], view)).toBe(true);
        expect(view.height).toBeCloseTo(0.024, 5);
        expect(zoomMapView(view, 100).height).toBeCloseTo(MIN_SHAPE_SPAN, 5);
    });

    it('brings a whole shape into view, zooming out when it is too large', () => {
        const {points} = build(zone, 'LINESTRING(-60 -20,60 20)');
        const line = points.findIndex((p) => p.shape?.kind === 'LineString');
        const near = fitMapView(points.filter((_, i) => i !== line));
        expect(isPointInView(points[line], near)).toBe(false);
        expect(isPointInView(points[line], revealPoint(near, points[line]))).toBe(true);
    });
});

describe('remapMapColumns with a geometry column', () => {
    const picked = {lat: -1, lon: -1, geometry: 1, wgs84: true, columns: ['id', 'shape']};

    it('keeps the WGS 84 answer only for the same columns', () => {
        expect(remapMapColumns(picked, ['id', 'shape'])).toBe(picked);
        const moved = remapMapColumns(picked, ['shape', 'id']);
        expect(moved?.geometry).toBe(0);
        expect(moved?.wgs84).toBe(false);
        expect(remapMapColumns(picked, ['id'])).toBeNull();
    });
});
