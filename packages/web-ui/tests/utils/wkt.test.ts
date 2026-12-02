import {describe, expect, it} from 'vitest';
import {
    geometryColumnConstraint,
    hasUnknownSrid,
    MAX_WKT_DEPTH,
    parseWkt,
    WKT_GEOMETRY_TYPES,
    type WktFailure,
} from '@/utils/wkt';

/** The canonical text of a value, or null when it is refused. */
const canonical = (text: string): string | null => {
    const parsed = parseWkt(text);
    return parsed.ok ? parsed.value.text : null;
};

/** The reason a value is refused. */
const failure = (text: string): WktFailure | null => {
    const parsed = parseWkt(text);
    return parsed.ok ? null : parsed.reason;
};

describe('wkt', () => {
    describe('parseWkt', () => {
        it.each([
            ['POINT(1 2)', 'POINT', 'POINT(1 2)'],
            ['LINESTRING(0 0,1 1)', 'LINESTRING', 'LINESTRING(0 0,1 1)'],
            ['POLYGON((0 0,1 0,1 1,0 0))', 'POLYGON', 'POLYGON((0 0,1 0,1 1,0 0))'],
            ['MULTIPOINT(1 2,3 4)', 'MULTIPOINT', 'MULTIPOINT(1 2,3 4)'],
            [
                'MULTILINESTRING((0 0,1 1),(2 2,3 3))',
                'MULTILINESTRING',
                'MULTILINESTRING((0 0,1 1),(2 2,3 3))',
            ],
            [
                'MULTIPOLYGON(((0 0,1 0,1 1,0 0)),((5 5,6 5,6 6,5 5)))',
                'MULTIPOLYGON',
                'MULTIPOLYGON(((0 0,1 0,1 1,0 0)),((5 5,6 5,6 6,5 5)))',
            ],
            [
                'GEOMETRYCOLLECTION(POINT(1 2),LINESTRING(0 0,1 1))',
                'GEOMETRYCOLLECTION',
                'GEOMETRYCOLLECTION(POINT(1 2),LINESTRING(0 0,1 1))',
            ],
        ])('reads a %s value', (text, type, expected) => {
            const parsed = parseWkt(text);
            expect(parsed.ok).toBe(true);
            expect(parsed.ok && parsed.value.type).toBe(type);
            expect(canonical(text)).toBe(expected);
        });

        it('reads the type name in any case', () => {
            expect(canonical('point(1 2)')).toBe('POINT(1 2)');
            expect(canonical('MultiPoint(1 2,3 4)')).toBe('MULTIPOINT(1 2,3 4)');
        });

        it('reads the whitespace around the parts freely', () => {
            expect(canonical('  POINT ( 1   2 )  ')).toBe('POINT(1 2)');
            expect(canonical('LINESTRING( 0 0 , 1 1 )')).toBe('LINESTRING(0 0,1 1)');
        });

        it('reads the numbers with a sign, a fraction and an exponent', () => {
            expect(canonical('POINT(-1.5 2)')).toBe('POINT(-1.5 2)');
            expect(canonical('POINT(+1 2)')).toBe('POINT(+1 2)');
            expect(canonical('POINT(1e2 2.5E-1)')).toBe('POINT(1e2 2.5E-1)');
            expect(canonical('POINT(.5 2)')).toBe('POINT(.5 2)');
        });

        it('refuses a number the number type cannot hold', () => {
            expect(parseWkt('POINT(1e999 2)').ok).toBe(false);
            expect(parseWkt('POINT(1e400 2)').ok).toBe(false);
            expect(parseWkt('LINESTRING(0 0,1e999 1)').ok).toBe(false);
        });

        it('reads a MULTIPOINT in the flat form', () => {
            expect(canonical('MULTIPOINT(1 2,3 4)')).toBe('MULTIPOINT(1 2,3 4)');
        });

        it('reads a MULTIPOINT in the nested form and keeps the flat form', () => {
            expect(canonical('MULTIPOINT((1 2),(3 4))')).toBe('MULTIPOINT(1 2,3 4)');
            expect(canonical('MULTIPOINT((1 2))')).toBe('MULTIPOINT(1 2)');
        });

        it.each([
            ['a flat point followed by a nested one', 'MULTIPOINT(1 2,(3 4))'],
            ['a nested point followed by a flat one', 'MULTIPOINT((1 2),3 4)'],
            ['a nested point without a point', 'MULTIPOINT((1 2),())'],
            ['a nested point with two points', 'MULTIPOINT((1 2 3))'],
        ])('refuses a MULTIPOINT with %s', (_label, text) => {
            expect(parseWkt(text).ok).toBe(false);
        });

        it('reads a polygon with a hole', () => {
            expect(canonical('POLYGON((0 0,10 0,10 10,0 0),(2 2,4 2,4 4,2 2))')).toBe(
                'POLYGON((0 0,10 0,10 10,0 0),(2 2,4 2,4 4,2 2))',
            );
        });

        it('reads a closed ring whose closing point is written differently', () => {
            // The ring closes on the value, not on the text.
            expect(canonical('POLYGON((0 0,1 0,1 1,0.0 0))')).toBe('POLYGON((0 0,1 0,1 1,0.0 0))');
        });

        it.each([
            ['an empty text', ''],
            ['a text that is not a geometry', 'hello'],
            ['a missing parenthesis', 'POINT(1 2'],
            ['an extra parenthesis', 'POINT(1 2))'],
            ['a missing coordinate', 'POINT(1)'],
            ['a coordinate without a space', 'POINT(1,2)'],
            ['a coordinate without a number', 'POINT(a 2)'],
            ['a third ordinate', 'POINT(1 2 3)'],
            ['text after the value', 'POINT(1 2); DROP TABLE t'],
            ['a line string with one point', 'LINESTRING(1 1)'],
            ['a ring with three points', 'POLYGON((0 0,1 0,0 0))'],
            ['an open ring', 'POLYGON((0 0,1 0,1 1,0 1))'],
            ['an empty geometry', 'POINT EMPTY'],
            ['an empty line string', 'LINESTRING EMPTY'],
            ['a dimension', 'POINT Z (1 2 3)'],
            ['a dimension without a space', 'POINTZ (1 2 3)'],
            ['a measure dimension', 'POINT M (1 2 3)'],
            ['an SRID', 'SRID=4326;POINT(1 2)'],
            ['a SQL function', "ST_GeomFromText('POINT(1 2)')"],
            ['a SQL point function', 'ST_Point(1, 2)'],
            ['a WKB hex string', '0x0101000000000000000000f03f400000000000004010'],
            ['a nested point in a point', 'POINT((1 2))'],
        ])('refuses %s', (_label, text) => {
            expect(parseWkt(text).ok).toBe(false);
        });

        it('names why a value is refused', () => {
            expect(failure('POINT EMPTY')).toBe('empty');
            expect(failure('POINT Z (1 2 3)')).toBe('dimension');
            expect(failure('SRID=4326;POINT(1 2)')).toBe('srid');
            expect(failure("ST_GeomFromText('POINT(1 2)')")).toBe('sql');
            expect(failure('0x0101000000')).toBe('binary');
            expect(failure('POINT(1 2')).toBe('syntax');
        });

        it('reads a collection at the depth bound', () => {
            const deep =
                'GEOMETRYCOLLECTION('.repeat(MAX_WKT_DEPTH) +
                'POINT(1 2)' +
                ')'.repeat(MAX_WKT_DEPTH);
            expect(parseWkt(deep).ok).toBe(true);
        });

        it('refuses a collection that nests deeper than the bound', () => {
            const deep =
                'GEOMETRYCOLLECTION('.repeat(MAX_WKT_DEPTH + 1) +
                'POINT(1 2)' +
                ')'.repeat(MAX_WKT_DEPTH + 1);
            expect(parseWkt(deep)).toEqual({ok: false, reason: 'depth'});
        });

        it('refuses a collection that nests ten thousand levels without throwing', () => {
            // A value that nests without bound would exhaust the stack. The
            // parser refuses it instead, and never throws at the caller.
            const deep = 'GEOMETRYCOLLECTION('.repeat(10_000) + 'POINT(1 2)' + ')'.repeat(10_000);
            let result: ReturnType<typeof parseWkt> | undefined;
            expect(() => {
                result = parseWkt(deep);
            }).not.toThrow();
            expect(result).toEqual({ok: false, reason: 'depth'});
        });
    });

    describe('geometryColumnConstraint', () => {
        it('leaves a column that is not spatial alone', () => {
            expect(geometryColumnConstraint('integer')).toEqual({kind: 'none'});
            expect(geometryColumnConstraint('character varying(255)')).toEqual({kind: 'none'});
            expect(geometryColumnConstraint(undefined)).toEqual({kind: 'none'});
        });

        it('gives a bare geometry column every type', () => {
            expect(geometryColumnConstraint('geometry')).toEqual({
                kind: 'wkt',
                types: [...WKT_GEOMETRY_TYPES],
            });
        });

        it('gives a column that declares a shape that shape alone', () => {
            expect(geometryColumnConstraint('geometry', 'geometry(Point)')).toEqual({
                kind: 'wkt',
                types: ['POINT'],
            });
            expect(geometryColumnConstraint('geometry', 'geometry(Polygon)')).toEqual({
                kind: 'wkt',
                types: ['POLYGON'],
            });
        });

        it('gives a shape-only column its shape, the way MySQL reports it', () => {
            expect(geometryColumnConstraint('point')).toEqual({kind: 'wkt', types: ['POINT']});
            expect(geometryColumnConstraint('linestring')).toEqual({
                kind: 'wkt',
                types: ['LINESTRING'],
            });
            expect(geometryColumnConstraint('geometrycollection')).toEqual({
                kind: 'wkt',
                types: ['GEOMETRYCOLLECTION'],
            });
        });

        it('accepts a column with SRID 0', () => {
            expect(geometryColumnConstraint('geometry', 'geometry(Point,0)')).toEqual({
                kind: 'wkt',
                types: ['POINT'],
            });
        });

        it('refuses a column that declares a coordinate system', () => {
            expect(geometryColumnConstraint('geometry', 'geometry(Point,4326)')).toEqual({
                kind: 'refused',
                reason: 'srid',
            });
            expect(geometryColumnConstraint('geometry', 'geometry(Polygon,3857)')).toEqual({
                kind: 'refused',
                reason: 'srid',
            });
        });

        it('refuses a malformed SRID', () => {
            expect(geometryColumnConstraint('geometry', 'geometry(Point,abc)')).toEqual({
                kind: 'refused',
                reason: 'srid',
            });
        });

        it('refuses every geography column, which always has a coordinate system', () => {
            expect(geometryColumnConstraint('geography')).toEqual({
                kind: 'refused',
                reason: 'geography',
            });
            expect(geometryColumnConstraint('geography', 'geography(Point)')).toEqual({
                kind: 'refused',
                reason: 'geography',
            });
            expect(geometryColumnConstraint('geography', 'geography(Point,4326)')).toEqual({
                kind: 'refused',
                reason: 'geography',
            });
        });

        it('refuses a shape this path does not know', () => {
            expect(geometryColumnConstraint('geometry', 'geometry(PointZ)')).toEqual({
                kind: 'refused',
                reason: 'unknown',
            });
            expect(geometryColumnConstraint('geometry', 'geometry(CircularString)')).toEqual({
                kind: 'refused',
                reason: 'unknown',
            });
        });

        it('refuses a type that does not read', () => {
            expect(geometryColumnConstraint('geometry', 'geometry(')).toEqual({
                kind: 'refused',
                reason: 'unknown',
            });
            // The second modifier is the reference system, so a second shape
            // is a reference system that is not a number.
            expect(geometryColumnConstraint('geometry', 'geometry(Point,Point)')).toEqual({
                kind: 'refused',
                reason: 'srid',
            });
        });

        it('reads the realistic PostgreSQL metadata, whose base type is USER-DEFINED', () => {
            expect(geometryColumnConstraint('USER-DEFINED', 'geometry(Point,4326)')).toEqual({
                kind: 'refused',
                reason: 'srid',
            });
            expect(geometryColumnConstraint('USER-DEFINED', 'geometry(Point)')).toEqual({
                kind: 'wkt',
                types: ['POINT'],
            });
        });

        it('reads the type in any case and with free whitespace', () => {
            expect(geometryColumnConstraint(' GEOMETRY ', ' geometry ( point ) ')).toEqual({
                kind: 'wkt',
                types: ['POINT'],
            });
            expect(geometryColumnConstraint('geometry', ' GEOMETRY ( POINT , 4326 ) ')).toEqual({
                kind: 'refused',
                reason: 'srid',
            });
        });

        it('refuses a native PostgreSQL type that is not a geometry', () => {
            // PostgreSQL has native `point` and `polygon` types: they take
            // their own syntax, not WKT.
            expect(geometryColumnConstraint('point', undefined, true)).toEqual({
                kind: 'refused',
                reason: 'native',
            });
            expect(geometryColumnConstraint('polygon', undefined, true)).toEqual({
                kind: 'refused',
                reason: 'native',
            });
        });

        it('keeps the shape-only columns of a MySQL connection', () => {
            expect(geometryColumnConstraint('point', undefined, false)).toEqual({
                kind: 'wkt',
                types: ['POINT'],
            });
            expect(geometryColumnConstraint('polygon', undefined, false)).toEqual({
                kind: 'wkt',
                types: ['POLYGON'],
            });
        });

        it('refuses a MySQL spatial column that declares a reference system', () => {
            // MySQL keeps the reference system in an attribute of the type.
            expect(geometryColumnConstraint('point', 'point SRID 4326')).toEqual({
                kind: 'refused',
                reason: 'srid',
            });
            expect(geometryColumnConstraint('polygon', 'polygon SRID 3857')).toEqual({
                kind: 'refused',
                reason: 'srid',
            });
        });

        it('accepts a MySQL spatial column with SRID 0 or none', () => {
            expect(geometryColumnConstraint('point', 'point SRID 0')).toEqual({
                kind: 'wkt',
                types: ['POINT'],
            });
            expect(geometryColumnConstraint('point', 'point')).toEqual({
                kind: 'wkt',
                types: ['POINT'],
            });
        });

        it('refuses a MySQL geometry column that declares a reference system', () => {
            // The generic geometry type carries the attribute too.
            expect(geometryColumnConstraint('geometry', 'geometry SRID 4326')).toEqual({
                kind: 'refused',
                reason: 'srid',
            });
        });

        it('leaves an ENUM column alone, even when a member names a reference system', () => {
            // MySQL keeps the ENUM declaration in the base type, so a member
            // may say "SRID" without the column being spatial.
            expect(geometryColumnConstraint("enum('uses SRID','none')")).toEqual({kind: 'none'});
            expect(geometryColumnConstraint("set('SRID 4326','none')")).toEqual({kind: 'none'});
        });

        it('refuses a spatial column whose reference system could not be read', () => {
            // The marker says the column may carry a reference system that this
            // path cannot name: nothing is written into it blind.
            expect(geometryColumnConstraint('point', 'point SRID unknown')).toEqual({
                kind: 'refused',
                reason: 'unknownSrid',
            });
            expect(geometryColumnConstraint('geometry', 'geometry SRID unknown')).toEqual({
                kind: 'refused',
                reason: 'unknownSrid',
            });
        });

        it('finds the marker in the type of a column', () => {
            expect(hasUnknownSrid('point SRID unknown')).toBe(true);
            expect(hasUnknownSrid('POINT SRID UNKNOWN')).toBe(true);
            expect(hasUnknownSrid('point SRID 4326')).toBe(false);
            expect(hasUnknownSrid('point')).toBe(false);
            // A member that says the words is not the marker's own type.
            expect(hasUnknownSrid("enum('SRID unknown','none')")).toBe(false);
            expect(hasUnknownSrid("set('SRID unknown','none')")).toBe(false);
        });

        it('reads a MySQL geometry collection column under either spelling', () => {
            // MySQL 8 reports a geometry collection column as `geomcollection`
            // (WL#2388), next to the `geometrycollection` spelling of the type
            // itself: both name the same shape.
            expect(geometryColumnConstraint('geomcollection', 'geomcollection')).toEqual({
                kind: 'wkt',
                types: ['GEOMETRYCOLLECTION'],
            });
            expect(geometryColumnConstraint('geometrycollection', 'geometrycollection')).toEqual({
                kind: 'wkt',
                types: ['GEOMETRYCOLLECTION'],
            });
        });

        it('refuses a MySQL geometry collection column that declares a reference system', () => {
            expect(geometryColumnConstraint('geomcollection', 'geomcollection SRID 4326')).toEqual({
                kind: 'refused',
                reason: 'srid',
            });
            expect(
                geometryColumnConstraint('geomcollection', 'geomcollection SRID unknown'),
            ).toEqual({kind: 'refused', reason: 'unknownSrid'});
        });

        it('refuses a MySQL spatial column with a malformed reference system', () => {
            expect(geometryColumnConstraint('point', 'point SRID abc')).toEqual({
                kind: 'refused',
                reason: 'srid',
            });
        });

        it('reads the full type before the base type', () => {
            expect(geometryColumnConstraint('point', 'geometry(Point)')).toEqual({
                kind: 'wkt',
                types: ['POINT'],
            });
        });
    });
});
