# AGENTS.md

All Tauri code lives in `src-tauri/src/transport/desktop/`, and desktop commands are thin wrappers over `src-tauri/src/application/`. Read [Backend layout](#backend-layout-desktop-and-web-transports) before a change or review that touches `src-tauri/`.

## Directives
Adhere to the rules defined in the [rules directory](./.rules/):
- [General Rules](./.rules/general.md) (Logging & Language)
- [Rust Rules](./.rules/rust.md) (Backend module structure and Rust testing)
- [TypeScript Rules](./.rules/typescript.md)
- [React Rules](./.rules/react.md)
- [Modal Styling Rules](./.rules/modals.md) (Modal component structure and styling)
- [Testing Conventions](./.rules/testing.md) (Test file organization and structure)
- [Design Token Rules](./.rules/design.md) (Theme tokens for colors, radii and fonts, and the themed `Select` instead of native selects; see also [DESIGN.md](./docs/DESIGN.md))
- [Accessibility Rules](./.rules/accessibility.md) (jsx-a11y lint, keyboard access, dialogs, focus, listbox selects)
- [Plugin Driver Rules](./.rules/plugins.md) (capabilities over driver ids, dialect-aware SQL, plugin contract)
- [Data Grid Rules](./.rules/datagrid.md) (logical cell addresses, geometry in both the normal and transposed layouts)

When reviewing pull requests, follow [REVIEW.md](./REVIEW.md).

## Creating feature issues

- Write issues in English and follow [the Feature Proposal template](./.github/ISSUE_TEMPLATE/feature_request.yml), including when creating issues through an API or CLI.
- Use the `[Feat]: ` title prefix and the existing `feature request` label. Check existing issues for duplicates and inspect available labels before adding other labels.
- Include Prerequisites, Feature Proposal, Motivation, Example, Acceptance criteria, and the Contributor notes footer. Add Where to start when concrete implementation pointers have been verified; do not invent file paths or claim unverified bugs.
- Keep each issue focused on one capability, with explicit scope and testable acceptance criteria. Link related issues when useful.
- Always retain the Contributor notes footer with links to the repository rules and [Discord](https://discord.com/invite/K2hmhfHRSt). Adapt implementation and validation notes to the issue and current repository layout.
- Assign `good first issue` only to bounded work with a clear implementation path that does not require architectural decisions or security-sensitive authorization changes. Do not apply it just because a UI change looks small.

## Backend layout: desktop and web transports

The Rust backend serves two transports over the same React frontend:

- **Tauri desktop app:** `src-tauri/src/transport/desktop/`
- **`tabularis web` server:** `src-tauri/src/transport/web/`

Shared logic lives in `src-tauri/src/application/` (and plain modules), so the app and the web behave the same.

- **Tauri code goes in `transport/desktop/` only.** That covers `#[tauri::command]`, `tauri_plugin_*`, and anything taking an `AppHandle`, `Window` or Tauri `State`. It is the only module behind the `desktop` cargo feature; `cargo build --no-default-features` builds the server without Tauri.
- **A desktop command is a thin wrapper over `application/`.** Implement the behaviour there, call it from the desktop command, and give the web RPC (`transport/web/rpc.rs`) a route to the same function.
- **The desktop command registry is in `transport/desktop/mod.rs`** (`run()` and `generate_handler!`), not in `lib.rs`.
- **CI enforces the boundary:** `cargo check --no-default-features` must pass, and a grep fails the build when `tauri::` or `tauri_plugin` appears outside `transport/desktop/`. See rule 7 in [Rust Rules](./.rules/rust.md).

**Branches started before this layout (October 2026):** rebase, move Tauri commands from shared modules such as `commands.rs` and `config.rs` into the mirrored file under `transport/desktop/`, register them in `transport/desktop/mod.rs`, and drop the `cfg(feature = "desktop")` attributes from shared modules. Commands with no frontend caller were removed in the move, so check that a command still has a caller before you bring it back.

<!-- gitnexus:start -->
<!-- gitnexus:keep -->
# GitNexus

Before changing a function that is used outside its own file, check its callers with `node .gitnexus/run.cjs impact <symbol> --direction upstream`: the desktop app and the web server share code, and a text search can miss a caller. Before a commit, `node .gitnexus/run.cjs detect-changes` lists the execution flows the diff touches.

The risk level is information, not a stop: report HIGH or CRITICAL in your summary and carry on. The index is local and not in git, so when `.gitnexus/` is missing or a command fails, search the code instead. The skills in `.claude/skills/gitnexus/` cover the other commands.
<!-- gitnexus:end -->
