import {useState} from 'react';
import {useTranslation} from 'react-i18next';
import {AlertTriangle, Download} from 'lucide-react';
import {InlineBanner} from '@/components/ui/InlineBanner';
import {ThemeDialog} from '@/components/ui/ThemeDialog';
import {ThemeDialogButton} from '@/components/ui/ThemeDialogButton';
import {usePlatformCapabilities} from '@/hooks/usePlatformCapabilities';
import {jsonExportKeys} from '@/utils/clipboard';
import {toErrorMessage} from '@/utils/errors';
import {buildExportFileName} from '@/utils/exportFileName';
import {downloadTextFile} from '@/utils/fileDownloads';
import type {ResultMapData} from '@/utils/resultMap';
import {formatMapAsGeoJson} from '@/utils/resultMapExport';
import type {QueryResult} from '@/types/editor';

interface ResultMapExportModalProps {
    onClose: () => void;
    result: QueryResult;
    data: ResultMapData;
    /** Columns the masking setting hides; they are not offered. */
    masked: ReadonlySet<number>;
    /** The map's own line about plotted, skipped and missing rows. */
    scope: string;
    tableName?: string | null;
}

/** Saves the plotted rows as GeoJSON with the columns the user picks (#2018). */
export function ResultMapExportModal({
    onClose,
    result,
    data,
    masked,
    scope,
    tableName,
}: ResultMapExportModalProps) {
    const {t, i18n} = useTranslation();
    const platform = usePlatformCapabilities();
    // By name, so a refresh that moves the columns keeps the same ones picked.
    const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const options = jsonExportKeys(result.columns)
        .map((name, column) => ({name, column}))
        .filter(({column}) => !masked.has(column));

    const toggle = (name: string) => {
        const next = new Set(picked);
        if (!next.delete(name)) next.add(name);
        setPicked(next);
    };

    const save = async () => {
        setBusy(true);
        setError('');
        try {
            const properties = options.filter(({name}) => picked.has(name));
            const saved = await downloadTextFile(platform, {
                fileName: buildExportFileName({tableName, extension: 'geojson'}),
                contents: formatMapAsGeoJson(
                    result,
                    data.points,
                    properties.map(({column}) => column),
                ),
                mimeType: 'application/geo+json',
                filters: [{name: 'GeoJSON', extensions: ['geojson']}],
            });
            if (saved) onClose();
        } catch (failure) {
            setError(t('editor.resultMap.exportFailed', {error: toErrorMessage(failure)}));
        } finally {
            setBusy(false);
        }
    };

    return (
        <ThemeDialog
            isOpen
            onClose={onClose}
            busy={busy}
            icon={<Download size={20} aria-hidden="true" />}
            title={t('editor.resultMap.exportGeoJson')}
            footer={
                <>
                    <ThemeDialogButton disabled={busy} onClick={onClose}>
                        {t('common.cancel')}
                    </ThemeDialogButton>
                    <ThemeDialogButton
                        variant="primary"
                        busy={busy}
                        icon={<Download size={16} aria-hidden="true" />}
                        disabled={data.plotted === 0}
                        onClick={() => void save()}
                    >
                        {t('common.save')}
                    </ThemeDialogButton>
                </>
            }
        >
            <div className="space-y-1 text-sm">
                <p className="m-0 font-medium text-primary">
                    {t('editor.resultMap.exportFeatures', {
                        count: new Intl.NumberFormat(i18n?.language || 'en').format(data.plotted),
                    })}
                </p>
                <p className="m-0 text-xs text-secondary">{scope}</p>
            </div>
            <fieldset disabled={busy} className="space-y-2">
                <legend className="text-xs font-medium text-secondary">
                    {t('editor.resultMap.exportProperties')}
                </legend>
                <p className="text-xs text-muted">{t('editor.resultMap.exportPropertiesHint')}</p>
                {options.map(({name, column}, index) => (
                    <label key={column} className="flex items-start gap-2 text-sm text-secondary">
                        <input
                            type="checkbox"
                            data-autofocus={index === 0 || undefined}
                            className="mt-1 shrink-0 accent-accent-primary"
                            checked={picked.has(name)}
                            onChange={() => toggle(name)}
                        />
                        <span className="min-w-0 break-words">{name}</span>
                    </label>
                ))}
            </fieldset>
            {error && (
                <InlineBanner
                    tone="red"
                    role="alert"
                    icon={<AlertTriangle size={16} aria-hidden="true" />}
                >
                    <p className="m-0 whitespace-pre-wrap break-words">{error}</p>
                </InlineBanner>
            )}
        </ThemeDialog>
    );
}
