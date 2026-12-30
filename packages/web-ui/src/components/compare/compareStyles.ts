import type {DiffKind} from '@/api/contract';

const FOCUS =
    'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus';

export const PRIMARY_BUTTON = `inline-flex items-center gap-1.5 whitespace-nowrap rounded px-3 py-1.5 text-sm font-medium bg-accent-primary text-inverse hover:bg-accent-primary/90 transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${FOCUS}`;

export const BUTTON = `inline-flex items-center gap-1.5 whitespace-nowrap rounded border border-strong bg-base px-2.5 py-1.5 text-xs text-secondary hover:text-primary hover:bg-surface-secondary transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${FOCUS}`;

export const ICON_BUTTON = `inline-flex items-center justify-center rounded p-1.5 text-secondary hover:text-primary hover:bg-surface-secondary transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${FOCUS}`;

export const CHECKBOX = `rounded border-default ${FOCUS}`;

/** How a kind of difference looks. The sign says it without the color. */
export const KIND_STYLE: Record<
    DiffKind,
    {sign: string; text: string; row: string; stripe: string; pressed: string}
> = {
    insert: {
        sign: '+',
        text: 'text-semantic-new',
        row: 'bg-semantic-new/10',
        stripe: 'bg-semantic-new',
        pressed: 'border-semantic-new/60 bg-semantic-new/10',
    },
    update: {
        sign: '~',
        text: 'text-semantic-modified',
        row: '',
        stripe: 'bg-semantic-modified',
        pressed: 'border-semantic-modified/60 bg-semantic-modified/10',
    },
    delete: {
        sign: '−',
        text: 'text-semantic-deleted',
        row: 'bg-semantic-deleted/10',
        stripe: 'bg-semantic-deleted',
        pressed: 'border-semantic-deleted/60 bg-semantic-deleted/10',
    },
};
