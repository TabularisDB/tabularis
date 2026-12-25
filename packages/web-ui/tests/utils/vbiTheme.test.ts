import {describe, expect, it} from 'vitest';
import {Builder} from '@visactor/vseed';
import {themeRegistry} from '@/themes/themeRegistry';
import type {ChartPalette} from '@/hooks/useChartPalette';
import type {Theme} from '@/types/theme';
import {buildCategoricalSeries} from '@/utils/chartPalette';
import {
    buildTabularisHostThemeToken,
    isLightThemeSurface,
    registerTabularisVseedTheme,
    resolveTabularisThemeMode,
} from '@/utils/vbiTheme';

function paletteFor(theme: Theme): ChartPalette {
    const categorical = buildCategoricalSeries(theme.colors);
    return {
        series: categorical,
        categorical,
        grid: theme.colors.border.subtle,
        tick: theme.colors.text.muted,
        axis: theme.colors.border.default,
        surface: theme.colors.bg.base,
        cursor: theme.colors.surface.hover,
        tooltipBackground: theme.colors.bg.tooltip,
        tooltipBorder: theme.colors.border.default,
        tooltipText: theme.colors.text.primary,
        radius: theme.layout.borderRadius.base,
        barRadius: 4,
    };
}

describe('vbiTheme', () => {
    describe('isLightThemeSurface', () => {
        it('distinguishes light and dark surfaces from relative luminance', () => {
            expect(isLightThemeSurface('#ffffff')).toBe(true);
            expect(isLightThemeSurface('#fdf6e3')).toBe(true);
            expect(isLightThemeSurface('#0f172a')).toBe(false);
            expect(isLightThemeSurface('#2e3440')).toBe(false);
            expect(isLightThemeSurface('not-a-color')).toBe(false);
        });
    });

    describe('resolveTabularisThemeMode', () => {
        it('maps every built-in Tabularis theme to its expected light or dark mode', () => {
            const byId = new Map(themeRegistry.getAllPresets().map((theme) => [theme.id, theme]));

            expect(resolveTabularisThemeMode(byId.get('tabularis-dark')!)).toBe('dark');
            expect(resolveTabularisThemeMode(byId.get('tabularis-light')!)).toBe('light');
            expect(resolveTabularisThemeMode(byId.get('nord')!)).toBe('dark');
            expect(resolveTabularisThemeMode(byId.get('dracula')!)).toBe('dark');
            expect(resolveTabularisThemeMode(byId.get('solarized-dark')!)).toBe('dark');
            expect(resolveTabularisThemeMode(byId.get('solarized-light')!)).toBe('light');
            expect(resolveTabularisThemeMode(byId.get('high-contrast')!)).toBe('dark');
        });
    });

    describe('buildTabularisHostThemeToken', () => {
        it('derives host workbench tokens directly from the active Tabularis theme', () => {
            const nord = themeRegistry.getPreset('nord')!;
            const token = buildTabularisHostThemeToken(nord);

            expect(token.colorPrimary).toBe(nord.colors.accent.primary);
            expect(token.colorBgContainer).toBe(nord.colors.bg.base);
            expect(token.colorBgElevated).toBe(nord.colors.bg.elevated);
            expect(token.colorText).toBe(nord.colors.text.primary);
            expect(token.colorTextSecondary).toBe(nord.colors.text.secondary);
            expect(token.colorBorder).toBe(nord.colors.border.strong);
            expect(token.colorBorderSecondary).toBe(nord.colors.border.default);
            expect(token.fontFamily).toBe(nord.typography.fontFamily.base);
            expect(typeof token.borderRadius).toBe('number');
        });
    });

    describe('registerTabularisVseedTheme', () => {
        it('registers every built-in theme with a deterministic preset key in VSeed', () => {
            for (const theme of themeRegistry.getAllPresets()) {
                const mode = resolveTabularisThemeMode(theme);
                const key = registerTabularisVseedTheme(theme, paletteFor(theme));
                expect(key).toBe(`tabularis-${theme.id}-${mode}`);
                expect(Builder.getTheme(key)).toBeDefined();
            }
        });

        it('updates the theme key when a custom theme changes colors in place', () => {
            const base = themeRegistry.getPreset('tabularis-dark')!;
            const customA: Theme = {
                ...base,
                id: 'custom-user-theme',
                isPreset: false,
                isReadOnly: false,
            };
            const customB: Theme = {
                ...customA,
                colors: {
                    ...customA.colors,
                    accent: {
                        ...customA.colors.accent,
                        primary: '#f97316',
                    },
                },
            };

            const keyA = registerTabularisVseedTheme(customA, paletteFor(customA));
            const keyB = registerTabularisVseedTheme(customB, paletteFor(customB));

            expect(keyA).toMatch(/^tabularis-custom-user-theme-dark-/);
            expect(keyB).toMatch(/^tabularis-custom-user-theme-dark-/);
            expect(keyA).not.toBe(keyB);
            expect(Builder.getTheme(keyA)).toBeDefined();
            expect(Builder.getTheme(keyB)).toBeDefined();
        });
    });
});
