import clsx from 'clsx';
import type {TitleBarItem} from '@/contexts/SettingsContext';
import {useDatabase} from '@/hooks/useDatabase';
import {useEditor} from '@/hooks/useEditor';
import {useOverlayTitleBar} from '@/hooks/useOverlayTitleBar';
import {
    resolveFlatMultiDbTabDatabase,
    resolveTabQuerySchema,
    usesMultiDatabaseLayout,
} from '@/utils/database';
import {getSqlFileName} from '@/utils/sqlFile';
import {webPath} from '@/utils/webBasePath';

/** Logo and name in the merged title bar. Clicks pass through, so the bar still drags. */
export const TitleBarBrand = ({showName = true}: {showName?: boolean}) =>
    useOverlayTitleBar().items.includes('logo') && (
        <div className="flex shrink-0 items-center gap-1.5 px-2 pointer-events-none select-none">
            <img src={webPath('/logo.svg')} alt="" className="size-5 shrink-0" />
            {showName && <span className="text-xs font-semibold text-primary">tabularis</span>}
        </div>
    );

const PATH_ITEMS = ['connection', 'database', 'schema', 'table'] as const;

type TitleBarPathProps = {className?: string} & {
    [item in Exclude<TitleBarItem, 'logo'>]?: string | null;
};

/**
 * What the window shows, from the connection down to the table. Empty parts and
 * repeats (MySQL's database is also its schema) are left out. The tooltip has it in full.
 */
export const TitleBarPath = ({className, ...names}: TitleBarPathProps) => {
    const {items, dragRegion} = useOverlayTitleBar();
    const parts = PATH_ITEMS.filter((item) => items.includes(item)).map((item) => names[item]);
    const path = parts.filter((part, index) => part && parts.indexOf(part) === index).join(' › ');
    return (
        <div
            {...dragRegion}
            title={path}
            className={clsx('min-w-0 truncate text-xs text-secondary select-none', className)}
        >
            {path}
        </div>
    );
};

/** The path of the active tab of the surrounding editor. */
export const ActiveTabPath = ({
    showConnection = true,
    className,
}: {
    showConnection?: boolean;
    className?: string;
}) => {
    const {activeTab} = useEditor();
    const {
        activeCapabilities,
        activeConnectionName,
        activeDatabaseName,
        activeSchema,
        selectedDatabases,
    } = useDatabase();
    const isMultiDb = usesMultiDatabaseLayout(activeCapabilities, selectedDatabases);
    const database =
        (isMultiDb && resolveFlatMultiDbTabDatabase(activeTab, selectedDatabases)) ||
        (activeTab?.database ?? activeDatabaseName);
    return (
        <TitleBarPath
            connection={showConnection ? activeConnectionName : null}
            database={database && getSqlFileName(database)}
            schema={
                activeCapabilities?.schemas === true
                    ? resolveTabQuerySchema(activeTab, isMultiDb, selectedDatabases, activeSchema)
                    : null
            }
            table={activeTab?.type === 'table' ? activeTab.activeTable : null}
            className={className}
        />
    );
};
