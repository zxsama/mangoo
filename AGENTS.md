# Repository Guidelines

## Project Structure & Module Organization

Mangoo is a Windows-first, contract-first local media browser. The main stack is Electron desktop, React + TypeScript + Vite UI, Rust + Axum Core, and SQLite WAL.

- `apps/desktop/`: Electron shell, Windows desktop adapter, window lifecycle, native dialogs, session-token handoff, and Core process lifecycle.
- `apps/web/`: React UI shared by desktop and future Web/Docker modes. UI code must talk to Core through `@mangoo/core-client` wrappers/hooks, not direct filesystem access.
- `contracts/core-api/`: OpenAPI contract for Core HTTP endpoints, DTO names, and status codes.
- `contracts/plugins/`: plugin manifest and permission contract.
- `crates/core/`: single Rust Core crate. Keep `api`, `db`, `decode`, `roots`, `scan`, `thumbnails`, `fsops`, `plugins`, `sync`, `manga_translator`, `watch`, and `tasks` as internal modules until boundaries are proven.
- `packages/core-client/`: TypeScript Core API client/types boundary.
- Multi-library: Desktop starts one Host Core from `MANGOO_HOST_DB_PATH` + `MANGOO_LIBRARIES_DIR`. Core owns the registry, managed-root identity/journals, and atomic active-Library runtime; switching uses the `/libraries/{libraryUuid}/activate` API without restarting Core or reloading the renderer. Web uses `@mangoo/core-client` for Library lifecycle and ordinary mutations carry the active context revision.
- `tools/checks/`: fast structure, contract, schema, desktop, web, and UI-design checks.
- `tests/` holds cross-package scenarios and their shared helpers. See the [scenario index](tests/README.md).
- `tools/bench/`: heavier benchmark harnesses and generated-data tooling.
- `docs/`: durable architecture, product, design, plans, benchmark reports, and release documentation.

## File Placement Rules

Keep the repository root clean. Root-level files are only for repository entrypoints or tool-required files such as `AGENTS.md`, `README.md`, `package.json`, `Cargo.toml`, Docker files, and launch helper scripts.

- Put durable documentation under `docs/`.
- Put implementation plans and design work under `docs/superpowers/plans/` or `docs/superpowers/specs/`.
- Put fast validation tooling under `tools/checks/`.
- Keep package tests with their owners. Put Web logic in `apps/web/tests/unit/`, renderer and process tests in `apps/web/tests/integration/`, and shared pages in `apps/web/tests/fixtures/`.
- Keep visual harness source in `tests/visual/` and generated output under `.tmp/visual-check/`.
- Put benchmark and reproducible experiment tooling under `tools/bench/`.
- Put temporary logs, screenshots, generated visual-check output, local databases, and scratch files under ignored folders such as `.tmp/`, `tmp/`, `.data/`, `.serena/`, or tool-specific ignored result directories.
- Do not commit `node_modules/`, `target/`, build output, SQLite databases, transient logs, benchmark result dumps, Serena cache/log files, or generated thumbnail/cache artifacts.

## Build, Test, and Development Commands

Run from the repository root.

- `npm run dev`: start Vite, build desktop main, and launch Electron/Core dev harness.
- `npm run test:fast` runs the boundaries, contracts, SQLite schema, tooling, Core client tests and Web logic without Electron or Rust.
- `npm run test:node` includes the fast tier, typechecks, SDK, plugin and Desktop tests. It does not launch Electron.
- `npm test` includes the Node tier, serial Web integration fixtures, Rust formatting and workspace tests. It requires the Rust toolchain.
- `npm run check:structure`: required directory, script, and boundary checks.
- `npm run check:core-api`: validate OpenAPI/Core API alignment.
- `npm run check:core-client`: validate `@mangoo/core-client` contract alignment, typecheck, and tests.
- `npm run check:desktop` validates the desktop boundary, types, process and bridge tests.
- `npm run check:web` validates the Web boundary, types, unit and integration tests. Run just one group with `npm run test:web:unit` or `npm run test:web:integration`.
- `npm run check:ui-design`: acrylic/frosted-glass / desktop shell / UI design guardrails.
- `npm run check:schema`: apply migrations to a temporary SQLite DB and verify schema/indexes.
- `npm run check:rust` checks formatting, prepares debug plugin artifacts and runs `cargo test --workspace`.

Workspace-scoped commands:

- `npm --workspace @mangoo/web run dev|build|typecheck|preview`
- `npm --workspace @mangoo/desktop run build|typecheck`
- `npm --workspace @mangoo/core-client run check|typecheck|test`
- `cargo test -p mangoo-core <test_name>`
- `cargo run -p mangoo-core` with `MANGOO_SESSION_TOKEN` set.

Desktop glass regressions require `npm run test:visual` on Windows. This enables the full OS-backdrop harness and can activate windows.

## Coding Style & Naming Conventions

- Use TypeScript/React patterns already present in `apps/web`; keep UI data access behind hooks and `@mangoo/core-client`.
- Do not add raw `fetch` calls, duplicate Core DTOs, or Node filesystem imports in `apps/web`.
- Keep Electron-only work in `apps/desktop`; do not bypass Core HTTP boundaries from feature UI code.
- Rust code should follow `cargo fmt` and stay inside `crates/core` modules unless a real split is planned and validated.
- New API paths start in `contracts/core-api/openapi.yaml`; new plugin capabilities start in `contracts/plugins/manifest.schema.json`; new tables/indexes require numbered SQLite migrations.
- Prefer small, scoped changes over speculative abstractions. Do not weaken validation scripts to make a change pass.

## UI And Desktop Shell Rules

The approved UI direction is documented in `docs/superpowers/specs/2026-05-16-mangoo-ui-liquid-glass-design.md`.

- Preserve the Eagle-like information architecture while keeping Mangoo visually distinct.
- Keep the Library workspace aligned with the Eagle-inspired browsing model now present in the app: titlebar layout switching, subfolder strip + content split in the center pane, and preview-toolbar parity for layout controls.
- Library layout modes are first-class product behavior. Treat `adaptive`, `waterfall`, `grid`, and `list` as a shared contract across App state, titlebar controls, MediaGrid geometry, scroll restoration, keyboard navigation, and visible/ahead thumbnail priority logic.
- Use one layered acrylic frosted-glass design language across Library, Settings, Plugins, Notification Center, menus, tooltips, dialogs, context menus, inspectors, and desktop chrome.
- Windows desktop must use real behind-window transparency/acrylic where required; do not fake it with a full-window renderer backing plate.
- Acrylic and frosted-glass materials belong on chrome, control, floating, and overlay layers. Media grids, preview canvases, and heavy content surfaces should remain sharp and stable.
- Four configurable glass material families and five semantic corner radii live in `apps/web/src/features/settings/interfaceStyle.ts`: Side (`--glass-side-*`), Center (`--glass-center-*`), Dialog (`--glass-dialog-*`), and Menu (`--glass-menu-*`, defaults `menuOpacity: 0.6` and `menuStrokeOpacity: 0.6`), plus `window` / `panel` / `control` / `content` / `compact` corner radii (defaults `8/8/8/8/4` px). Reuse these tokens everywhere instead of hardcoding per-component glass fills, strokes, or radii.
- All interactive elements share ONE hover highlight: a single cursor-centred circular glow driven globally by `apps/web/src/design/liquid-glass/LiquidGlassSurface.tsx` (`updateInteractiveAffordancePointers`), styled on `[data-interactive-pointer-target]::before/::after` in `styles.css`, with params in `features/settings/interfaceStyle.ts`. Never add a per-element `:hover` border/background or a second glow subsystem. Opt an element out with `data-pointer-glow="off"`. Selection/active state uses a background fill, not a border ring. See CLAUDE.md → "Unified Pointer-Highlight System" for the full contract (the mask-composite corner-AA limitation and the O(near-cursor) driver design are documented there).
- Popup, menu, tooltip, and dialog work must use the shared overlay glass system (`OverlayProvider` + `overlayRegionalBlur.ts` + `overlay.css`) rather than ad hoc transparency or CSS `backdrop-filter: blur()`. Titlebar popovers, context menus, notification popovers, global tooltips, and modal dialogs sit above shell chrome with synchronous SVG regional flatten-then-blur (`backdrop-filter: none` on portal surfaces to avoid broken element-edge flattening and Windows Acrylic vertical compositing streaks), shared menu/dialog fills, and consistent z-index stacking.
- All hover and focus hints must go through the single `GlobalTooltipHost` (`apps/web/src/design/overlays/GlobalTooltipHost.tsx` + `tooltipModel.ts`). It consumes the shared `--glass-menu-*` material, passive regional blur (`placement: "above-layers"`), aligned text and `<kbd>` shortcut chips, and non-linear enter/exit motion. Never rely on unstyled native browser tooltips or build a second tooltip component.
- A control or surface may have only one thin visible boundary for its shape. Never combine base borders, inset/bevel strokes, sharp shadow rings and an outer focus ring on the same shape. Keyboard focus must remain clear by emphasizing the single boundary; preserve the global pointer effect without introducing another concentric edge. Enforce this in the shared UI-design checks. Separate parent-panel and child-control boundaries are legitimate.
- Every instantaneous UI, layout, geometry, and visual state change (thumbnail dimension-refresh reflows, layout/zoom/folder-mode shifts, reading-mode and scope-tab switches, scrubber thumbs, hover previews, page turns, preview frame switches, preview return shrink animations, zoom/scroll damping, inline rename boxes, frame stepper panels, tooltips, and popovers) must transition with non-linear easing (`cubic-bezier(0.22, 1, 0.36, 1)`, `cubic-bezier(0.32, 0.72, 0, 1)`, or exponential damping) rather than linear ramps or abrupt 1-frame snaps, and must honor `prefers-reduced-motion: reduce`.
- Media and surface transitions must be flicker-free: keep the outgoing frame, poster/thumbnail underlay, or loading spinner visible until the incoming image, spread, video first frame, or dimension payload is decoded and ready to paint. Never blank to the background, flash `#000` on video mount, or drop an opaque outgoing frame before the replacement frame is ready during scrubbing, page turning, mode switching, zooming, or layout re-anchoring.
- Preview reading modes (`single`, `manga`, `double-page`) share one merged selector panel in `PreviewRenderMenu`, preserve session playback positions, and render video through a hidden decoder `<video>` painted onto an opaque 2D `<canvas>` (`alpha: false`, `object-fit: cover`) across all reading modes (`PreviewVideo` and `StageVideoSurface`) to prevent Windows DirectComposition YUV dark-edge flicker.
- Shell, pointer highlight, titlebar drag, acrylic, rounded-corner, and dialog material changes must be guarded by `npm run check:ui-design` and the desktop visual regression harness.
- CDP `Page.captureScreenshot` does not reflect real on-display anti-aliasing (screenshots look smoother than the physical compositor at dpr=1). For AA-sensitive UI, verify on the real window with the user; screenshots stay reliable for layout, state, and whether elements rendered. Keep Electron pinned in `apps/desktop/package.json` and re-test acrylic on drag-maximize when changing versions.

## Testing Guidelines

Code and tests move together. Follow [the testing strategy](docs/testing-strategy.md). Use a focused test for a local edit, `test:fast` for short feedback, or `test:node` for shared TypeScript changes. Each broader tier includes the preceding one. Avoid running them back to back on the same revision. Keep GUI, large data and release checks explicit.

- New directory: update `docs/project-structure.md` and `tools/checks/validate-structure.mjs`.
- New API path: update OpenAPI first, then client/Core/UI, then checks.
- New table or hot-path index: add a migration and update `tools/checks/validate_sqlite_schema.py`.
- UI boundary changes: run `npm run check:web` and relevant focused UI checks.
- Layout-mode or popup-surface changes: verify `npm run check:web` and perform a real desktop interaction pass that covers layout switching, preview return, subfolder-strip interaction, and compact popover/dialog layering.
- Desktop shell/material changes: run `npm run check:desktop`, `npm run check:ui-design`, and the OS-backdrop visual harness.
- Broad or release-facing changes: run `npm test` before claiming completion.

## Serena MCP / LSP Semantic Navigation

Use Serena REPL first for code navigation. Follow the global AGENTS.md rules for session handling, scoped queries, timeouts, and fallback. The Codex server starts with `--context=codex --project-from-cwd`. In this checkout, confirm that the active project is `Mangoo` before querying symbols or writing memories.

- Call `initial_instructions` for the current session ID. If needed, pass it to `activate_project` with the checkout path. Send the same `session` and Python `code` to `serena_repl`.
- For a known file, start with `s.lsp.get_symbols_overview(relative_path=...)`. For a name alone, use `s.fs.search_for_pattern` in a specific subdirectory, then call `s.lsp.find_symbol` and `s.lsp.find_referencing_symbols` against the defining file. Pass `reference_file` to `s.lsp.get_diagnostics_for_symbol`. Check signatures with `s.info("lsp")`.
- Combine related reads and return a small final expression. Use `rg` for literal text, documentation, configuration, or when Serena cannot answer a query.

The local `.serena/` directory is ignored by Git. Its `project.yml` selects `typescript` for Electron, React and shared packages, plus `rust` for the Cargo workspace. Leave `agent_interface` unset to inherit the global REPL setting. Keep machine-specific overrides in `project.local.yml`.

For a **fresh checkout** without `.serena/project.yml`, run `serena project create . --name Mangoo --language typescript --language rust` from the repository root. Existing checkouts reuse their configuration, caches and memories. Use `serena project health-check .` for startup problems, `serena project index .` for optional index warm-up, and `serena memories check .` after editing memory links. Reconnect the MCP server after changing the interface.

## Commit & Pull Request Guidelines

Use Git. Keep commits focused and use short imperative or conventional-style messages, for example `fix(web): preserve grid scroll state` or `Stabilize desktop glass shell`.

Before committing:

- Check `git status --short` and avoid mixing unrelated user changes.
- Run the narrowest meaningful verification for the touched area.
- For large UI/desktop changes, rerun the critical checks immediately before commit.
- Do not amend existing commits unless explicitly requested.

PRs or review notes should include scope, touched subsystems, verification commands/results, and screenshots or visual evidence for UI/acrylic changes.

## Agent-Specific Instructions

- Read nearby code, contracts, and validation scripts before editing.
- Preserve user changes already present in the worktree; do not revert unrelated dirty files.
- Prefer global primitives and validators over local one-off CSS/logic patches, especially for acrylic/frosted-glass materials, shell, titlebar, dialog, and pointer-highlight work.
- Do not claim success without fresh verification evidence. If checks are skipped or blocked, say so directly.
- For desktop acrylic/interface work, treat `npm run check:ui-design`, `npm run check:web`, `npm run check:desktop`, and the OS-backdrop visual harness as the expected verification set.
