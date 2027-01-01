# Modal Styling Rules

This document defines the standard styling and structural patterns for all modal components in Tabularis. Colors, radii and fonts follow the theme tokens in [DESIGN.md](../docs/DESIGN.md) and [design.md](./design.md); never use Tailwind palette classes or `text-white`.

## File Location

- **Primary location**: `packages/web-ui/src/components/modals/*.tsx` - for standalone modals
- **Secondary location**: `packages/web-ui/src/components/ui/*.tsx` - when modal is part of a larger UI component set

## Component Structure

### 1. Props Interface

Every modal must follow this interface pattern:

```typescript
interface XxxModalProps {
  isOpen: boolean;           // Controls modal visibility
  onClose: () => void;       // Close handler
  // ... additional specific props
}
```

### 2. Standard Imports

```typescript
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Loader2, X } from "lucide-react"; // Loading spinner + close icon
import { Modal } from "@/components/ui/Modal";
import { useTabularisClient } from "@/hooks/useTabularisClient"; // For backend calls
import { useAlert } from "@/hooks/useAlert"; // For notifications (showAlert)
```

Call the backend with `useTabularisClient()` and `client.call(...)`. ESLint fails on a direct `@tauri-apps/*` import, because the same modal also runs in the web version.

### 3. Render Pattern

Wrap the panel in the shared `Modal` (`packages/web-ui/src/components/ui/Modal.tsx`). It renders the overlay in a portal, returns nothing while `isOpen` is false, and closes on Escape. The panel inside carries the dialog semantics:

```tsx
const { t } = useTranslation();
const titleId = useId();

return (
  <Modal isOpen={isOpen} onClose={onClose}>
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      className="bg-elevated border border-strong rounded-xl shadow-2xl w-[600px] max-h-[90vh] overflow-hidden flex flex-col"
    >
      {/* Header */}
      <div className="flex items-center justify-between p-4 border-b border-default bg-base">
        <div className="flex items-center gap-3">
          <div className="p-2 bg-accent-{tone}/15 rounded-lg">
            <Icon size={20} className="text-accent" />
          </div>
          <div>
            <h2 id={titleId} className="text-lg font-semibold text-primary">{t("xxx.title")}</h2>
            <p className="text-xs text-secondary">{t("xxx.subtitle")}</p>
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={t("common.close")}
          className="text-secondary hover:text-primary transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
        >
          <X size={20} />
        </button>
      </div>

      {/* Content */}
      <div className="p-6 space-y-6 overflow-y-auto">
        {/* Modal content goes here */}
      </div>

      {/* Footer (optional) */}
      <div className="p-4 border-t border-default bg-base/50 flex justify-end gap-3">
        {/* Cancel and primary buttons, see Buttons below */}
      </div>
    </div>
  </Modal>
);
```

For a small complete modal with a form, see `packages/web-ui/src/components/modals/SetCellsValueModal.tsx`.

## Visual Styling Standards

### Overlay
- Comes from the shared `Modal`. Pass `overlayClassName` only when a modal needs a different layer or alignment.

### Container
- `bg-elevated` - Use elevated background color
- `border border-strong` - Strong border for definition
- `rounded-xl` - Large border radius (12px)
- `shadow-2xl` - Large shadow for depth
- `w-[600px]` - Standard width (600px)
- `max-h-[90vh] overflow-hidden` - Prevent overflow on small screens
- `flex flex-col` - Vertical layout

### Header
- `p-4 border-b border-default bg-base` - Padding, bottom border, base background
- Icon container: `p-2 bg-accent-{tone}/15 rounded-lg` - Tinted theme accent
- Icon: `text-accent` for information, configuration and connections; `text-accent-secondary` (tools, integrations, schema changes), `text-accent-success`, `text-accent-warning` or `text-accent-error` for the other tones
- Title: `text-lg font-semibold text-primary`
- Subtitle: `text-xs text-secondary`

### Content
- `p-6 space-y-6` - Consistent padding and vertical spacing
- `overflow-y-auto` - Scrollable if content exceeds height

### Form Elements (when applicable)

**Labels:**
- `text-xs uppercase font-bold text-muted` - Small, uppercase, muted color

**Inputs:**
- `w-full px-3 py-2 bg-base border border-strong rounded-lg text-primary focus:border-focus focus:outline-none`

**Textareas:**
- Same as inputs with `resize-none` to prevent manual resizing

### Footer
- `p-4 border-t border-default bg-base/50` - Padding, top border, semi-transparent background
- `flex justify-end gap-3` - Right-aligned buttons with gap

### Buttons

**Primary Action:**
- `px-4 py-2 bg-accent-primary hover:bg-accent-primary/90 text-inverse rounded-lg text-sm font-medium transition-colors`
- Add `shadow-lg shadow-accent-primary/10` for emphasis on important actions

**Secondary/Cancel:**
- `px-4 py-2 text-secondary hover:text-primary transition-colors text-sm`

**Danger Action:**
- `px-4 py-2 bg-accent-error hover:bg-accent-error/90 text-on-accent-error rounded-lg text-sm font-medium transition-colors`

**Icon Buttons:**
- `p-2 bg-surface-secondary text-secondary hover:text-primary rounded transition-all`
- Position with `absolute` when inside relative containers

## Theming Guidelines

### Icon Colors (Semantic)
- **`accent-secondary`** (`bg-accent-secondary/15`, `text-accent-secondary`): Tools, integrations, advanced features, schema changes
- **`accent-primary`** (`bg-accent-primary/15`, icon `text-accent`): Information, configuration, connections
- **`accent-success`** (`bg-accent-success/15`, `text-accent-success`): Success, confirmation, enabled states
- **`accent-error`** (`bg-accent-error/15`, `text-accent-error`): Danger, delete, error states
- **`accent-warning`** (`bg-accent-warning/15`, `text-accent-warning`): Warnings
- **`semantic-pk`**, **`semantic-fk`**, **`semantic-index`**: Primary keys, foreign keys and indexes in data views

### Status Indicators

**Success Badge:**
```tsx
<div className="flex items-center gap-2 text-accent-success bg-accent-success/10 px-3 py-1 rounded-full text-xs font-medium border border-accent-success/25">
  <Check size={14} />
  <span>{t("xxx.installed")}</span>
</div>
```

**Loading State:**
```tsx
<div className="text-center py-8 text-muted">
  <Loader2 size={24} className="animate-spin mx-auto mb-2" />
  {t("xxx.loading")}
</div>
```

## Content Patterns

### Description Box
Use for explanatory text at the top of the modal:
```tsx
<div className="bg-surface-secondary/50 p-4 rounded-lg border border-strong">
  <p className="text-sm text-secondary leading-relaxed">
    {t("xxx.description")}
  </p>
</div>
```

### Info Row
Use for displaying key-value information:
```tsx
<div className="flex items-center justify-between bg-base p-4 rounded-lg border border-default">
  <div className="flex items-center gap-3">
    <div className={`w-3 h-3 rounded-full ${isActive ? 'bg-accent-success' : 'bg-surface-tertiary'}`} />
    <div>
      <div className="font-medium text-primary">{t("xxx.label")}</div>
      <div className="text-xs text-muted font-mono mt-1">{value}</div>
    </div>
  </div>
  {/* Status or action */}
</div>
```

## Accessibility Requirements

The general rules are in [accessibility.md](./accessibility.md). For modals:

1. **Close Button**: Include the X button in the top-right corner, with a translated `aria-label`
2. **Focus Management**: Use `autoFocus` on the primary input field
3. **Escape Key**: `Modal` handles it, and with stacked modals it closes only the top one. Don't add another listener
4. **Backdrop Click**: Optional, with `closeOnBackdrop`

## Best Practices

1. **Translations**: All user-facing text must use `useTranslation()` hook
2. **Loading States**: Show loading indicator during async operations
3. **Error Handling**: Display inline errors or use dialog notifications
4. **Form Validation**: Validate before submitting, show inline errors
5. **Consistent Width**: Use 600px for standard modals, adjust only when necessary
6. **Scrollable Content**: Ensure content is scrollable with `overflow-y-auto` when needed
