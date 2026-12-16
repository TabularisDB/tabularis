# Tabularis design tokens

Tabularis is themed end to end: the twelve built-in themes and every theme package
(light, dark, high contrast, square-cornered, retro font stacks) restyle the whole
application from one declarative JSON file. That only works if the UI never paints a
color, radius or font of its own. This document is the contract between the theme
engine and the components. `node scripts/check-theme-tokens.mjs` (part of `pnpm lint`)
enforces the parts that can be checked mechanically.

## How a theme reaches the UI

1. A theme definition (`packages/web-ui/src/schemas/theme-definition-v1.json`) declares `colors`,
   `typography.fontFamily`, `layout.borderRadius` and the Monaco `editor` colors.
2. `applyThemeToCSS` (`packages/web-ui/src/themes/themeUtils.ts`) writes every token to a CSS variable
   on `<html>` and sets `color-scheme`, then caches the base colors so the next startup
   paints them before React mounts (`packages/web-ui/src/utils/themeBoot.ts`, read by `index.html`).
3. `packages/web-ui/src/index.css` exposes the variables to Tailwind in `@theme`, derives the status
   variables from the accents, and aliases Tailwind's radius steps to the theme radii.
4. Components use only the utilities below. Monaco receives its own theme through
   `generateMonacoTheme`; ReactFlow and Recharts read `currentTheme.colors` from
   `useTheme()` because SVG attributes cannot resolve CSS variables reliably.

## Tokens and their utilities

| Intent | Theme token | CSS variable | Tailwind utilities |
| --- | --- | --- | --- |
| Window background | `bg.base` | `--bg-base` | `bg-base` |
| Raised panel, modal body | `bg.elevated` | `--bg-elevated` | `bg-elevated` |
| Popover, dropdown | `bg.overlay` | `--bg-overlay` | `bg-overlay` |
| Input field | `bg.input` | `--bg-input` | `bg-input` |
| Tooltip | `bg.tooltip` | `--bg-tooltip` | `bg-tooltip` |
| Card, list row | `surface.primary` | `--surface-primary` | `bg-surface-primary` |
| Secondary surface, chip | `surface.secondary` | `--surface-secondary` | `bg-surface-secondary` |
| Tertiary surface, disabled track | `surface.tertiary` | `--surface-tertiary` | `bg-surface-tertiary` |
| Hover | `surface.hover` | `--surface-hover` | `bg-surface-hover` |
| Selection | `surface.active` | `--surface-active` | `bg-surface-active` |
| Body text | `text.primary` | `--text-primary` | `text-primary` |
| Supporting text | `text.secondary` | `--text-secondary` | `text-secondary` |
| Hints, placeholders | `text.muted` | `--text-muted` | `text-muted`, `placeholder:text-muted` |
| Disabled text | `text.disabled` | `--text-disabled` | `text-disabled` |
| Accent-colored text, links, icons | `text.accent` | `--text-accent` | `text-accent` |
| Text on the primary accent fill | `text.inverse` | `--text-inverse` | `text-inverse` |
| Text on another accent fill | derived from the fill | `--text-on-accent-*` | `text-on-accent-success`, `text-on-accent-error`, `text-on-accent-warning`, `text-on-accent-secondary`, `text-on-accent-info` |
| Primary action fill, selection | `accent.primary` | `--accent-primary` | `bg-accent-primary`, `border-accent-primary`, `ring-accent-primary`, `accent-accent-primary` (never `text-accent-primary`) |
| Tools, schema changes, themes | `accent.secondary` | `--accent-secondary` | `*-accent-secondary` |
| Success, connected, run | `accent.success` | `--accent-success` | `*-accent-success` |
| Warning, needs attention | `accent.warning` | `--accent-warning` | `*-accent-warning` |
| Error, danger, delete | `accent.error` | `--accent-error` | `*-accent-error` |
| Informational notice | `accent.info` | `--accent-info` | `*-accent-info` |
| Borders | `border.subtle/default/strong` | `--border-*` | `border-subtle`, `border-default`, `border-strong` |
| Focus ring and focused input border | `border.focus` | `--border-focus` | `focus:border-focus`, `focus-visible:ring-focus`, `focus-visible:outline-focus`, `focus-ring` |
| Data types in results | `semantic.string/number/boolean/date/null` | `--semantic-*` | `text-semantic-string` ... |
| Primary key, foreign key, index | `semantic.primaryKey/foreignKey/index` | `--semantic-pk/fk/index` | `text-semantic-pk`, `text-semantic-fk`, `text-semantic-index` |
| Modified, deleted, new rows | `semantic.modified/deleted/new` | `--semantic-*` | `bg-semantic-modified/20`, `text-semantic-deleted`, `border-semantic-new` |
| UI font | `typography.fontFamily.base` | `--font-base` | inherited from `body`; the "Theme default" font setting keeps it, an explicit font overrides it |
| Code font | `typography.fontFamily.mono` | `--font-mono` | `font-mono` |
| Result grid font (user setting) | | `--font-result` | `font-result` |
| Corner radius | `layout.borderRadius.sm/base/lg/xl` | `--radius-*` | `rounded`, `rounded-sm`, `rounded-md`, `rounded-lg`, `rounded-xl`, `rounded-2xl` |

Every accent utility accepts Tailwind opacity: `bg-accent-error/10` is a tinted
background, `border-accent-error/30` a soft border, `hover:bg-accent-primary/90` the
hover state of a solid button. The status variables `--color-error*`,
`--color-success*`, `--color-warning*` and `--color-info*` (utilities `text-error-text`,
`bg-error-bg`, `border-error-border` and so on) are derived from the accents in
`index.css` and are equivalent to those tints.

## Recipes

| Element | Classes |
| --- | --- |
| Primary button | `bg-accent-primary hover:bg-accent-primary/90 text-inverse rounded-lg` |
| Danger button | `bg-accent-error hover:bg-accent-error/90 text-on-accent-error rounded-lg` |
| Run / confirm button | `bg-accent-success hover:bg-accent-success/90 text-on-accent-success` |
| Secondary button | `text-secondary hover:text-primary` |
| Soft (tinted) button | `bg-accent-primary/15 border border-accent-primary/25 text-accent hover:bg-accent-primary/25` |
| Text input | `bg-base border border-strong rounded-lg text-primary placeholder:text-muted focus:border-focus focus:outline-none` |
| Select / dropdown | `Select` from `packages/web-ui/src/components/ui/Select.tsx` (never a native `<select>`), trigger via `variant` and `mono`, menu `bg-elevated border border-strong` |
| Checkbox / radio | `accent-accent-primary` |
| Modal header icon tile | `bg-accent-primary/15 rounded-lg` with `text-accent` icon |
| Link, accent label, accent icon | `text-accent hover:text-primary` |
| Error banner | `bg-accent-error/10 border border-accent-error/30 text-accent-error rounded-lg` |
| Warning banner | `bg-accent-warning/10 border border-accent-warning/30 text-accent-warning rounded-lg` |
| Status chip / badge | `toneStyle()` and `TONE_*` from `packages/web-ui/src/utils/tones.ts` |
| Modal overlay | `fixed inset-0 bg-black/50 backdrop-blur-sm` (neutral scrim, allowed) |
| Selected row | `bg-accent-primary/10 border-l-4 border-accent-primary`, row number `text-accent` |
| Inserted / modified / deleted row | `semantic.new` / `semantic.modified` / `semantic.deleted` tokens |
| Active rail item | `bg-accent-primary text-inverse` |
| Glow behind an indicator | `shadow-[0_0_6px_var(--accent-primary)]` |
| Inline style needing alpha | `tint("var(--accent-primary)", 20)` from `packages/web-ui/src/utils/tones.ts` |

Meaning drives the token, not hue. Blue in a mock-up means `accent-primary`, red means
`accent-error`, green `accent-success`, amber `accent-warning`, purple `accent-secondary`.
Two states that must be told apart use two different tokens, never two shades of one.

Fills and text are different tokens on purpose. `accent.primary` may be a fluorescent
yellow or a pale purple that is unreadable as text on the theme's background, so themes
ship `text.accent` for words and icons in the accent hue: always `text-accent`, never
`text-accent-primary`. Likewise `text.inverse` is only guaranteed to read on
`accent.primary`; labels over the other fills use `text-on-accent-*`, which derives black
or white from the fill's own lightness. Focus states use `border.focus`, a color themes
choose to stand out against their inputs (Highlighter uses pink on a yellow accent).

## Rules

1. No Tailwind palette classes (`text-blue-400`, `bg-red-900/20`, `border-amber-500/30`,
   `ring-indigo-500`, `from-purple-500`, `accent-blue-500`, `placeholder-slate-500`).
2. No hex, `rgb()` or `hsl()` literals in TSX or TS. Read `currentTheme.colors` through
   `useTheme()` when a library needs a resolved color; use `var(--token)` or `tint()` in
   inline styles. Neutral black or white shadows are the only literal allowed.
3. `text-white` only on user-picked or brand colors (connection tiles, swatch check
   marks). Over the primary accent use `text-inverse`, over any other accent fill
   `text-on-accent-*`; for hover brightening use `hover:text-primary`.
10. `text-accent-primary` does not exist: accent-colored text and icons are `text-accent`.
    Focus borders, rings and outlines use the `focus` token, not `accent-primary`.
4. `bg-black/50` scrims are fine; anything else black or white must be a token.
5. Radii come from the theme: `rounded*` utilities are already mapped, never write
   `rounded-[6px]` or `borderRadius: 6`. Use `theme.layout.borderRadius.*` in inline styles.
6. Fonts come from the theme or the user setting: `font-mono`, `font-result`, or
   `var(--font-base)`. Never hardcode a family in components.
7. Never force `color-scheme`; `applyThemeToCSS` sets it on `<html>` and native controls
   inherit it. Do not assume a dark background anywhere.
8. Diagrams and charts (ReactFlow, Recharts) take their colors from `currentTheme.colors`
   so they follow theme changes at runtime.
9. Exceptions are identities, not styling: brand marks, driver and paradigm colors,
   colors the user picked. They live in the `ALLOWLIST` of
   `scripts/check-theme-tokens.mjs` with a reason. Do not add UI files there.
11. Selects are the themed `Select`, never a native `<select>` or `<option>`: the OS popup
    ignores the theme. ESLint (`no-restricted-syntax`) enforces it; see `.rules/design.md`.

## Contrast

Every built-in theme meets WCAG 2.2 AA on the token pairs the UI paints, listed in
`CONTRAST_PAIRS` in `packages/web-ui/src/utils/themeContrast.ts`:

- 4.5:1 for `text.primary`, `text.secondary` and `text.muted` on `bg.base`, `bg.elevated`,
  `bg.overlay` and `surface.secondary`; `text.primary` also on `bg.tooltip` and
  `surface.tertiary`.
- 4.5:1 for `text.accent` on those surfaces, `text.inverse` on `accent.primary` and the
  derived `text-on-accent-*` label on each accent fill.
- 4.5:1 for accent fills used as status text (`text-accent-error`, `text-accent-success`,
  ...) and for every `semantic.*` data color on `bg.base` and `bg.elevated`.
- 3:1 for `border.focus` on `bg.base`, `bg.elevated` and `bg.input`.
- 4.5:1 for `text.primary` and `text.secondary` on a 10% accent tint (`bg-accent-*/10`) over
  `bg.base` and `bg.elevated`, and 3:1 for the accent itself (icons) on that tint. Text on a
  status tint stays neutral: color the icon or border, not the text, use `text.secondary`
  rather than `text.muted`, and show hover with a stronger border, not a stronger tint. The
  audit composites these as `tint:accent.<tone>/10@<surface>` tokens. Rows that carry status
  icons hover with `surface.hover` at 40% (`hover:bg-surface-hover/40`), checked for text and
  for those icons. Tokens nest, so a chip on such a row is checked as its own tint over the
  row (`tint:accent.error/10@tint:surface.hover/40@bg.base`): Visual Explain's diagnostic
  chips are audited on bare, hovered and selected (`bg-accent-info/10`) rows.
- `text.primary` reads stronger than `text.secondary`, which reads stronger than
  `text.muted`.

`text.disabled` is exempt, as WCAG exempts inactive controls. When a pair fails, the test
prints the nearest color with the same hue that passes; prefer adjusting lightness over
changing hue so ported palettes stay recognizable. Painting a new combination (say
`text-muted` on `bg-surface-tertiary`) means adding it to `CONTRAST_PAIRS` first.

## Responsive layout

One frontend serves desktop windows, tablets and phones (tracking issue #1580). These
conventions keep every screen on the same breakpoints instead of each inventing its own.

### Breakpoints

| Layout       | Width                     | Tailwind                     | Typical use                                        |
| ------------ | ------------------------- | ---------------------------- | -------------------------------------------------- |
| Compact      | below 48rem               | `max-md:`                    | Phones, narrow windows: one work surface at a time |
| Intermediate | 48rem to just under 64rem | `md:max-lg:`                 | Tablets, half-screen windows                       |
| Wide         | 64rem and up              | unprefixed (today's layout)  | Desktop                                            |

These match the `md` (48rem) and `lg` (64rem) values in `BREAKPOINTS`. The pixel
equivalents (768 px, 768 to 1023 px, and 1024 px) assume a 16px browser default font.

The thresholds come from the shell itself: the icon rail (64 px) and the explorer at its
default width (256 px) take 320 px, so below 48rem the main area would be narrower than
448 px next to them. With the row editor open (384 px by default) the main area keeps
320 px at 64rem and gets squeezed below that.

`md` and `lg` are pinned in the `@theme` block of `packages/web-ui/src/index.css`;
`BREAKPOINTS` in `packages/web-ui/src/utils/responsive.ts` holds the same values (in
rem, so media queries scale with the browser's default font size) for code. Change them together.

Existing screens are written for wide windows with unprefixed classes. When migrating
one, add the compact and intermediate rules with `max-md:` and `max-lg:` so the desktop
layout stays exactly as it is.

### Container queries

When a component's room depends on the panel it sits in (split panes, sidebars, plugin
hosts, dialogs) rather than on the window, mark the parent `@container` and use `@sm:`,
`@md:` ... on the children. Unlike media queries, container query `rem` follows the root
font size (14 px, set by the font size setting), so use an explicit size such as
`@min-[480px]:` when an exact width matters.

### Input capability

Width and input are independent: a narrow desktop window gets the compact layout with a
mouse, and a touch laptop keeps the wide layout with a finger.

- Use `pointer-coarse:` / `pointer-fine:` for touch-specific sizing, never a width
  breakpoint.
- Primary touch controls aim for 44×44 CSS px: `pointer-coarse:min-h-touch
  pointer-coarse:min-w-touch` (the `touch` spacing token is 44 px), or extend the hit area
  with padding.
- Anything reachable only on hover or through a context menu needs a visible entry point
  on touch; long press must not be the only route.

### Viewport and safe areas

- The viewport meta in `packages/web-ui/index.html` sets `viewport-fit=cover` and
  `interactive-widget=resizes-content`. Never add `maximum-scale` or `user-scalable=no`:
  browser zoom must keep working.
- The root shell (`MainLayout`) uses `h-dvh`, which follows mobile browser chrome as it
  expands and collapses, and `safe-area-padding` (`env(safe-area-inset-*)`, 0 on desktop).
  Do not use `h-screen` or `100vh` for full-height surfaces: `100vh` is the height with the
  toolbar collapsed, so the bottom of the page is clipped while it shows. Use `h-full`
  inside the shell and `h-dvh` for a standalone page root. Overlays cap their height with `100dvh`, as
  `PluginModalProvider` does with `max-h-[calc(100dvh-2rem)]`.
- The software keyboard is not handled by `dvh` alone. Chromium on Android resizes the
  layout (thanks to `interactive-widget`), iOS Safari does not; forms must keep their
  fields and actions inside a scroll region so a focused field can be scrolled into view,
  and use `window.visualViewport` only where that is not enough. Check on real devices.

### Scrolling ownership

`html`, `body` and `#root` never scroll. Each surface owns exactly one scroll region
(`flex-1 min-h-0 overflow-auto`, with `min-w-0` on flex children so they can shrink).
Tables, code editors and canvases keep their own deliberate horizontal scroll; nothing
else may widen the document, from 320 CSS px up.

### Behavior

Presentation belongs in CSS. Use `useViewportLayout()` or `useMediaQuery()` from
`packages/web-ui/src/hooks/useMediaQuery.ts` (with `MEDIA_QUERIES`) only when behavior
changes, for example rendering a drawer instead of a resizable panel. Responsive changes
must never write preferences: do not save panel widths or collapsed state in reaction to
a resize; derive the rendered value instead, so returning to a wide window restores the
saved desktop layout.

## Checking your work

```sh
pnpm lint:theme            # token conformance, also part of pnpm lint
pnpm test:contrast         # WCAG AA contrast of every built-in theme
pnpm typecheck && pnpm test
```

The `Design & Accessibility` workflow runs both checks and ESLint (with `jsx-a11y`) on
every pull request that touches the UI.

Then open Settings, Appearance and switch between Tabularis Light, High Contrast and a
package with strong opinions (the Oddities themes ship square corners, a red background
and yellow accents). Everything you touched must recolor, keep its contrast and square
its corners with the theme.
