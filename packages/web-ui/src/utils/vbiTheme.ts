import {registerCustomTheme, type CustomThemeConfig} from '@visactor/vseed';
import type {HostThemeToken, ThemeMode} from '@visactor/vbi-component/theme';
import type {ChartPalette} from '@/hooks/useChartPalette';
import {hexToRgb} from '@/themes/colorUtils';
import type {Theme} from '@/types/theme';
import {radiusToPixels} from '@/utils/chartPalette';

/**
 * Computes relative luminance of a hex color to distinguish light vs dark themes
 * without hardcoding theme IDs or color literals.
 */
export function isLightThemeSurface(hexColor: string): boolean {
    const rgb = hexToRgb(hexColor);
    if (!rgb) return false;
    const toLinear = (channel: number) => {
        const s = channel / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    const luminance =
        0.2126 * toLinear(rgb.r) + 0.7152 * toLinear(rgb.g) + 0.0722 * toLinear(rgb.b);
    return luminance > 0.35;
}

/** Resolves whether a Tabularis theme maps to VBI light or dark mode. */
export function resolveTabularisThemeMode(theme: Theme): ThemeMode {
    return theme.monacoTheme?.base === 'vs' || isLightThemeSurface(theme.colors.bg.base)
        ? 'light'
        : 'dark';
}

/**
 * Maps Tabularis's active theme tokens into `@visactor/vbi-component`'s `HostThemeToken`
 * so the ChartEditor workbench (Field Sidebar, Channel Shelves, Nested AND/OR Tree Filters)
 * natively adopts Tabularis's Dark, Light, Nord, Solarized, Dracula, High-Contrast, or custom themes.
 */
export function buildTabularisHostThemeToken(theme: Theme): HostThemeToken {
    const {colors, typography, layout} = theme;
    return {
        colorPrimary: colors.accent.primary,
        colorBgContainer: colors.bg.base,
        colorBgElevated: colors.bg.elevated,
        colorBgLayout: colors.bg.elevated,
        colorText: colors.text.primary,
        colorTextSecondary: colors.text.secondary,
        colorBorder: colors.border.strong,
        colorBorderSecondary: colors.border.default,
        borderRadius: radiusToPixels(layout.borderRadius.base),
        fontFamily: typography.fontFamily.base,
    };
}

function withAlpha(hexColor: string, alpha: number): string {
    const rgb = hexToRgb(hexColor);
    if (!rgb) return hexColor;
    const clamped = Math.max(0, Math.min(1, alpha));
    const byte = Math.round(clamped * 255)
        .toString(16)
        .padStart(2, '0');
    const clean = hexColor.replace(/^#/, '');
    if (clean.length === 6) return `#${clean}${byte}`;
    if (clean.length === 3) {
        const expanded = clean
            .split('')
            .map((ch) => ch + ch)
            .join('');
        return `#${expanded}${byte}`;
    }
    return hexColor;
}

function hashThemeSignature(parts: readonly string[]): string {
    let hash = 0x811c9dc5;
    for (const part of parts) {
        for (let i = 0; i < part.length; i++) {
            hash ^= part.charCodeAt(i);
            hash = Math.imul(hash, 0x01000193);
        }
        hash ^= 0x1f;
        hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(36);
}

/**
 * Registers a VSeed custom theme synced to Tabularis's active theme tokens and
 * categorical chart palette, returning its registered theme key.
 */
export function registerTabularisVseedTheme(theme: Theme, palette: ChartPalette): string {
    const {colors} = theme;
    const mode = resolveTabularisThemeMode(theme);
    const isLight = mode === 'light';
    const colorScheme = palette.categorical.length > 0 ? palette.categorical : palette.series;
    const baseThemeKey = `tabularis-${theme.id}-${mode}`;
    // Preset themes are read-only; custom themes include a deterministic color signature
    // so live edits in the Theme Editor immediately repaint Canvas charts and pivot tables.
    const themeKey = theme.isPreset
        ? baseThemeKey
        : `${baseThemeKey}-${hashThemeSignature([
              colors.bg.base,
              colors.border.default,
              colors.border.strong,
              colors.text.primary,
              colors.text.secondary,
              colors.surface.secondary,
              colors.surface.tertiary,
              colors.surface.hover,
              colors.accent.primary,
              colors.accent.success,
              colors.accent.error,
              palette.tick,
              palette.axis,
              palette.grid,
              ...colorScheme,
          ])}`;

    registerCustomTheme(themeKey, ({lightTheme, darkTheme}): CustomThemeConfig => {
        const base = isLight ? lightTheme : darkTheme;
        const baseConfig = base.config ?? {};
        const nextConfig: Record<string, unknown> = {...baseConfig};

        const tableTheme = {
            ...(baseConfig.pivotTable ?? {}),
            backgroundColor: 'transparent',
            bodyBackgroundColor: 'transparent',
            borderColor: colors.border.default,
            bodyFontColor: colors.text.primary,
            headerFontColor: colors.text.secondary,
            headerBackgroundColor: colors.surface.secondary,
            hoverBodyBackgroundColor: withAlpha(colors.accent.primary, 0.16),
            hoverBodyInlineBackgroundColor: withAlpha(colors.accent.primary, 0.08),
            hoverHeaderBackgroundColor: colors.surface.hover,
            hoverHeaderInlineBackgroundColor: colors.surface.tertiary,
            selectedBorderColor: colors.accent.primary,
            selectedBackgroundColor: withAlpha(colors.accent.primary, 0.18),
            barPositiveColor: withAlpha(colors.accent.success, 0.45),
            barNegativeColor: withAlpha(colors.accent.error, 0.45),
            barAxisColor: colors.border.strong,
        };

        nextConfig.table = tableTheme;
        nextConfig.pivotTable = tableTheme;

        for (const [chartKey, chartCfg] of Object.entries(baseConfig)) {
            if (chartKey === 'table' || chartKey === 'pivotTable') continue;
            if (!chartCfg || typeof chartCfg !== 'object') continue;
            const cfg = chartCfg as Record<string, unknown>;
            const nextChartCfg: Record<string, unknown> = {
                ...cfg,
                backgroundColor: 'transparent',
            };

            if (cfg.color && typeof cfg.color === 'object') {
                nextChartCfg.color = {
                    ...(cfg.color as Record<string, unknown>),
                    colorScheme,
                };
            }
            if (cfg.label && typeof cfg.label === 'object') {
                nextChartCfg.label = {
                    ...(cfg.label as Record<string, unknown>),
                    labelColor: colors.text.secondary,
                };
            }
            if (cfg.legend && typeof cfg.legend === 'object') {
                nextChartCfg.legend = {
                    ...(cfg.legend as Record<string, unknown>),
                    labelColor: colors.text.secondary,
                };
            }
            if (cfg.xAxis && typeof cfg.xAxis === 'object') {
                const axis = cfg.xAxis as Record<string, unknown>;
                nextChartCfg.xAxis = {
                    ...axis,
                    label:
                        axis.label && typeof axis.label === 'object'
                            ? {...(axis.label as Record<string, unknown>), labelColor: palette.tick}
                            : {labelColor: palette.tick},
                    line:
                        axis.line && typeof axis.line === 'object'
                            ? {...(axis.line as Record<string, unknown>), lineColor: palette.axis}
                            : {lineColor: palette.axis},
                    grid:
                        axis.grid && typeof axis.grid === 'object'
                            ? {...(axis.grid as Record<string, unknown>), gridColor: palette.grid}
                            : {gridColor: palette.grid},
                };
            }
            if (cfg.yAxis && typeof cfg.yAxis === 'object') {
                const axis = cfg.yAxis as Record<string, unknown>;
                nextChartCfg.yAxis = {
                    ...axis,
                    label:
                        axis.label && typeof axis.label === 'object'
                            ? {...(axis.label as Record<string, unknown>), labelColor: palette.tick}
                            : {labelColor: palette.tick},
                    line:
                        axis.line && typeof axis.line === 'object'
                            ? {...(axis.line as Record<string, unknown>), lineColor: palette.axis}
                            : {lineColor: palette.axis},
                    grid:
                        axis.grid && typeof axis.grid === 'object'
                            ? {...(axis.grid as Record<string, unknown>), gridColor: palette.grid}
                            : {gridColor: palette.grid},
                };
            }
            if (cfg.pivotGrid && typeof cfg.pivotGrid === 'object') {
                nextChartCfg.pivotGrid = {
                    ...(cfg.pivotGrid as Record<string, unknown>),
                    borderColor: colors.border.default,
                    bodyFontColor: colors.text.primary,
                    headerFontColor: colors.text.secondary,
                    titleFontColor: colors.text.primary,
                    chartGridColor: palette.grid,
                    axisLabelColor: palette.tick,
                };
            }

            nextConfig[chartKey] = nextChartCfg;
        }

        return {
            ...base,
            config: nextConfig,
        } as CustomThemeConfig;
    });

    return themeKey;
}
