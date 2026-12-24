import {Info} from 'lucide-react';
import {useTranslation} from 'react-i18next';

/** What to do when a plugin did not get its Node.js. */
export function NodeRuntimeHint() {
    const {t} = useTranslation();
    return (
        <div className="bg-accent-primary/10 border border-accent-primary/25 rounded-lg p-3 flex items-start gap-3">
            <Info size={15} className="text-accent mt-0.5 shrink-0" aria-hidden="true" />
            <ul className="list-disc space-y-1 pl-4 text-xs text-accent">
                <li>{t('settings.plugins.nodeRuntime.hintConnection')}</li>
                <li>{t('settings.plugins.nodeRuntime.hintInstall')}</li>
            </ul>
        </div>
    );
}
