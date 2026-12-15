import {defineDecoration} from '@tabularis/plugin-api';

export default defineDecoration('explorer.table.decoration', ({table}) => {
    const comment = table.comment?.trim();
    if (!comment) return null;
    return {
        secondaryText: comment,
        tooltip: `${table.name} — ${comment}`,
    };
});
