# TypeScript Rules
1. **No Explicit Any:** ESLint fails on `any`. Use `unknown` with type guards, or a local interface when an external type is missing.
