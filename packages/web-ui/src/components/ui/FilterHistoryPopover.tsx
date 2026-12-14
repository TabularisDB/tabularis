import {useTranslation} from 'react-i18next';
import {ArrowUpDown, Filter} from 'lucide-react';
import {clearFilterHistory, readFilterHistory, type FilterHistoryKind} from '@/utils/filterHistory';
import {Select} from './Select';

interface FilterHistoryPopoverProps {
    scope: string;
    kind: FilterHistoryKind;
    onSelect: (clause: string) => void;
}

export const FilterHistoryPopover = ({scope, kind, onSelect}: FilterHistoryPopoverProps) => {
    const {t} = useTranslation();
    const label = t(kind === 'where' ? 'toolbar.history.where' : 'toolbar.history.sort');
    const Icon = kind === 'where' ? Filter : ArrowUpDown;

    return (
        <Select
            ariaLabel={label}
            value={null}
            onChange={onSelect}
            variant="inline"
            className="-m-1 shrink-0"
            triggerClassName="hover:bg-surface-tertiary aria-expanded:text-accent"
            mono
            searchPlaceholder={t('toolbar.history.search')}
            noResultsLabel={t(
                kind === 'where'
                    ? 'toolbar.history.whereNoMatches'
                    : 'toolbar.history.sortNoMatches',
            )}
            actionMenu={{
                icon: <Icon size={14} aria-hidden="true" />,
                loadOptions: () => readFilterHistory(scope, kind),
                emptyLabel: t(
                    kind === 'where' ? 'toolbar.history.whereEmpty' : 'toolbar.history.sortEmpty',
                ),
                clearLabel: t('toolbar.history.clear'),
                onClear: () => clearFilterHistory(scope, kind),
            }}
        />
    );
};
