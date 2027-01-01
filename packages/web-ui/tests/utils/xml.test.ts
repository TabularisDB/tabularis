import {describe, expect, it} from 'vitest';
import {formatXml, isXmlContent} from '@/utils/xml';

describe('xml', () => {
    describe('formatXml', () => {
        it('indents nested elements one per line', () => {
            expect(formatXml('<a><b><c/></b></a>')).toBe(
                ['<a>', '  <b>', '    <c/>', '  </b>', '</a>'].join('\n'),
            );
        });

        it('keeps leaf text on the same line as its tags', () => {
            expect(formatXml('<a><name>users</name><empty></empty></a>')).toBe(
                ['<a>', '  <name>users</name>', '  <empty>', '  </empty>', '</a>'].join('\n'),
            );
        });

        it("does not split on '>' inside quoted attribute values", () => {
            const xml =
                '<RelOp NodeId="0"><ScalarOperator ScalarString="[o].[total]>(0) AND [c].[id]<(10)"/></RelOp>';
            expect(formatXml(xml)).toBe(
                [
                    '<RelOp NodeId="0">',
                    '  <ScalarOperator ScalarString="[o].[total]>(0) AND [c].[id]<(10)"/>',
                    '</RelOp>',
                ].join('\n'),
            );
        });

        it('keeps declarations, comments and CDATA as single lines', () => {
            const xml = '<?xml version="1.0"?><!-- plan --><a><![CDATA[SELECT 1 > 0]]></a>';
            expect(formatXml(xml)).toBe(
                [
                    '<?xml version="1.0"?>',
                    '<!-- plan -->',
                    '<a>',
                    '  <![CDATA[SELECT 1 > 0]]>',
                    '</a>',
                ].join('\n'),
            );
        });

        it('keeps quotes in processing instructions apart from tags', () => {
            expect(formatXml("<?pi don't?><a/>")).toBe("<?pi don't?>\n<a/>");
        });

        it('never indents below zero on unbalanced input', () => {
            expect(formatXml('</a><b/>')).toBe('</a>\n<b/>');
        });
    });

    describe('isXmlContent', () => {
        it('accepts well-formed documents, with or without a declaration', () => {
            expect(isXmlContent('<a><b/></a>')).toBe(true);
            expect(isXmlContent(' \n<?xml version="1.0"?>\n<a x="1">t</a>\n')).toBe(true);
        });

        it('accepts documents with an element of their own named parsererror', () => {
            expect(isXmlContent('<parsererror/>')).toBe(true);
            expect(isXmlContent('<a><parsererror>x</parsererror></a>')).toBe(true);
        });

        it('rejects malformed markup, fragments and plain text', () => {
            expect(isXmlContent('<a><b></a>')).toBe(false);
            expect(isXmlContent('<a/><b/>')).toBe(false);
            expect(isXmlContent('< 5 items')).toBe(false);
            expect(isXmlContent('plain')).toBe(false);
            expect(isXmlContent('')).toBe(false);
        });

        it('rejects values that are not strings', () => {
            expect(isXmlContent(null)).toBe(false);
            expect(isXmlContent({a: 1})).toBe(false);
        });
    });
});
