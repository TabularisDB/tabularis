import {describe, expect, it} from 'vitest';
import {parseSelectionReply} from '@/utils/aiSelectionReply';

describe('parseSelectionReply', () => {
    it('recognizes explicit actions in JSON fences', () => {
        const edit = {action: 'edit', sql: 'SELECT 2', markdown: '**Changed**'};
        expect(parseSelectionReply('```json\n' + JSON.stringify(edit) + '\n```')).toEqual(edit);
        const chart = '{"action":"chart","type":"bar"}';
        expect(parseSelectionReply(chart)).toEqual({action: 'chart', spec: chart, markdown: ''});
    });

    it('unwraps Markdown and keeps ordinary code examples in the answer', () => {
        const markdown = '**Example**\n\n```sql\nSELECT 1\n```';
        expect(parseSelectionReply('```markdown\n' + markdown + '\n```')).toEqual({
            action: 'answer',
            markdown,
        });
        for (const text of [
            markdown,
            '{"action":"edit",',
            'SELECT 1',
            '{"action":"edit","sql":""}',
        ]) {
            expect(parseSelectionReply(text)).toEqual({action: 'answer', markdown: text});
        }
    });
});
