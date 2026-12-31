import {useState} from 'react';
import {useTranslation} from 'react-i18next';
import {CheckCircle2} from 'lucide-react';
import clsx from 'clsx';
import {AVAILABLE_FONTS} from '@/utils/settings';

interface FontPickerProps {
    value: string;
    onChange: (font: string) => void;
    getPreviewCSS: (fontName: string) => string;
    inputId: string;
    /**
     * Optional extra tile rendered before the bundled fonts, e.g. a
     * "Same as interface" choice. `value` is what gets stored on selection.
     */
    inheritOption?: {value: string; label: string; previewCSS: string};
}

export function FontPicker({
    value,
    onChange,
    getPreviewCSS,
    inputId,
    inheritOption,
}: FontPickerProps) {
    const {t} = useTranslation();
    const isPreset =
        AVAILABLE_FONTS.some((f) => f.name === value) ||
        (inheritOption !== undefined && value === inheritOption.value);
    const [customFont, setCustomFont] = useState(() => (!isPreset && value ? value : ''));

    return (
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
            {inheritOption && (
                <button
                    onClick={() => onChange(inheritOption.value)}
                    className={clsx(
                        'p-3 rounded-xl border transition-all text-start',
                        value === inheritOption.value
                            ? 'bg-surface-secondary border-accent-primary shadow-lg shadow-accent-primary/20'
                            : 'bg-base border-default hover:border-strong',
                    )}
                >
                    <div className="flex items-center justify-between mb-2">
                        <span className="text-sm font-medium text-primary">
                            {inheritOption.label}
                        </span>
                        {value === inheritOption.value && (
                            <CheckCircle2 size={16} className="text-accent" />
                        )}
                    </div>
                    <p
                        className="text-xs text-muted truncate"
                        style={{fontFamily: inheritOption.previewCSS}}
                    >
                        Aa Bb Cc 123
                    </p>
                </button>
            )}
            {AVAILABLE_FONTS.map((font) => (
                <button
                    key={font.name}
                    onClick={() => onChange(font.name)}
                    className={clsx(
                        'p-3 rounded-xl border transition-all text-start',
                        value === font.name
                            ? 'bg-surface-secondary border-accent-primary shadow-lg shadow-accent-primary/20'
                            : 'bg-base border-default hover:border-strong',
                    )}
                >
                    <div className="flex items-center justify-between mb-2">
                        <span className="text-sm font-medium text-primary">{font.label}</span>
                        {value === font.name && <CheckCircle2 size={16} className="text-accent" />}
                    </div>
                    <p
                        className="text-xs text-muted truncate"
                        style={{fontFamily: getPreviewCSS(font.name)}}
                    >
                        Aa Bb Cc 123
                    </p>
                </button>
            ))}

            {/* Custom font */}
            <button
                onClick={() => (document.getElementById(inputId) as HTMLInputElement)?.focus()}
                className={clsx(
                    'p-3 rounded-xl border transition-all text-start relative',
                    !isPreset
                        ? 'bg-surface-secondary border-accent-primary shadow-lg shadow-accent-primary/20'
                        : 'bg-base border-default hover:border-strong',
                )}
            >
                <div className="flex items-center justify-between mb-3">
                    <span className="text-sm font-medium text-primary">
                        {t('settings.fonts.custom')}
                    </span>
                    {!isPreset && <CheckCircle2 size={16} className="text-accent" />}
                </div>
                <div className="space-y-2">
                    <input
                        autoCorrect="off"
                        autoCapitalize="off"
                        autoComplete="off"
                        spellCheck={false}
                        id={inputId}
                        type="text"
                        placeholder={t('settings.fonts.customPlaceholder')}
                        value={customFont}
                        onChange={(e) => setCustomFont(e.target.value)}
                        onBlur={() => {
                            if (customFont.trim()) onChange(customFont.trim());
                        }}
                        onKeyDown={(e) => {
                            if (e.key === 'Enter' && customFont.trim()) {
                                onChange(customFont.trim());
                                (e.target as HTMLInputElement).blur();
                            }
                        }}
                        className={clsx(
                            'w-full bg-base border rounded-lg px-3 py-2 text-sm text-primary focus:outline-none focus:border-focus transition-colors',
                            !isPreset && customFont === value
                                ? 'border-accent-primary'
                                : 'border-strong',
                        )}
                    />
                    <p
                        className="text-xs text-muted truncate"
                        style={{fontFamily: customFont || 'inherit'}}
                    >
                        {customFont || t('settings.fonts.enterFontName')}
                    </p>
                </div>
            </button>
        </div>
    );
}
