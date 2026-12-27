# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Mangoo is a Windows-first local media browser that indexes existing folders without importing originals. It is contract-first: every cross-process boundary (HTTP API, plugin manifest, SQLite schema) is defined before implementation so the Electron shell, React UI, Rust Core, and tests stay aligned.

The stack: Electron desktop shell, React + TypeScript + Vite UI, Rust + Axum Core service, SQLite WAL (with planned FTS5).

## Common Commands

Run from the repo root.

```text
npm run test:fast         # boundaries, tools, contracts, schema, client and Web logic
npm run test:node         # adds typechecks, plugins, SDK and Desktop tests
npm test                  # adds Web integration and the Rust workspace
npm run test:visual       # Windows desktop interaction and OS backdrop
npm run dev               # vite dev server + build desktop + spawn electron (dev harness)
npm run check:structure   # required dirs/files, package scripts, openapi paths, plugin caps
npm run check:core-api    # validates contracts/core-api/openapi.yaml shape
npm run check:core-client # @mangoo/core-client contract-vs-types check + typecheck
npm run check:desktop     # desktop adapter, typecheck and tests
npm run check:web         # Web boundary, typecheck, unit and integration tests
npm run check:schema      # python: applies migrations to a temp sqlite, verifies tables/indexes
npm run check:rust        # fmt, bundled plugin preparation and cargo test --workspace
```

Workspace-scoped commands:

```text
npm --workspace @mangoo/web run build|dev|typecheck|preview
npm --workspace @mangoo/desktop run build|typecheck
npm --workspace @mangoo/core-client run check|typecheck
cargo test -p mangoo-core <test_name>     # run a single Rust test
cargo run  -p mangoo-core                 # requires MANGOO_SESSION_TOKEN env var
```

`check:schema` requires Python 3. The Rust gate checks PATH and the Cargo home bin directory. Missing Rust tools fail the full gate. Use `test:node` for Node and Python work. Select one cumulative tier per change and add the focused checks in [the testing strategy](docs/testing-strategy.md).

## High-Level Architecture

Three processes, one contract:

```text
Electron main (apps/desktop)
  spawns mangoo-core.exe via cargo run, holds session token + bind addr
  opens BrowserWindow pointing at the vite dev server or built bundle
    |
React UI (apps/web)
  uses @mangoo/core-client over HTTP only; never touches the filesystem
    |
Rust Core (crates/core)
  axum router + sqlite + scan/thumbnails/fsops/plugins/watch modules
```

The desktop shell (`apps/desktop/src/main.ts`, `core-process.ts`, `core-session.ts`) generates a session token, allocates a bind address, sets `MANGOO_SESSION_TOKEN` / `MANGOO_CORE_ADDR` / `MANGOO_HOST_DB_PATH` / `MANGOO_LIBRARIES_DIR` / `MANGOO_ALLOWED_ORIGIN`, then spawns one long-lived Host Core. `tools/dev/run-dev.mjs` is the dev orchestrator: it starts Vite (forced to `127.0.0.1:5173 --strictPort`), builds the desktop TS, then launches Electron against `apps/desktop/dist/main.js`.

### Security Boundary

- All Core API requests carry `X-Mangoo-Session: <token>`. Desktop owns the token lifecycle and passes it to both Core (env var) and the renderer (preload bridge).
- Dev CORS is opt-in through `MANGOO_ALLOWED_ORIGIN` and must remain **exact origin only**. Do not introduce wildcard origins or disable Electron web security.
- Electron picks a dynamic loopback port before spawning Core. Explicit `MANGOO_CORE_ADDR` / `MANGOO_CORE_URL` overrides are honored but must agree on host/port. Local URL bind derivation supports `localhost` normalization and IP literals only — arbitrary hostnames are rejected.
- `MANGOO_CORE_EXTERNAL=1` runs against an externally launched Core; in that mode `MANGOO_CORE_URL` and `MANGOO_SESSION_TOKEN` must both be set explicitly. Desktop will not generate a token for external Core mode.
- Token is currently exposed to renderer; future hardening will proxy Core requests through preload/main. Don't design new code around direct renderer-to-Core.

### Contract-First Boundaries

- `contracts/core-api/openapi.yaml` is the single source of truth for HTTP endpoints, DTO names, and status codes. UI, Core, and tests all flow from it.
- `packages/core-client` (`@mangoo/core-client`) holds a hand-maintained `generated-contract.ts` aligned to the OpenAPI by `scripts/check-contract.mjs`. Treat it as a generator placeholder: edit when the contract changes, never the other way around.
- `packages/notification-contract` (`@mangoo/notification-contract`) owns the type-only Desktop/Web preload boundary for notification snapshots, history, actions, subscriptions, and process logs. It reuses generated Core operation types and must remain free of runtime Node dependencies.
- `contracts/plugins/manifest.schema.json` defines plugin manifest fields and capabilities (`decoder`, `metadata`, `action`, `import-provider`).
- SQLite schema is current through catalog migration `0058` and Host migration `0027`. Version `0014` is the code-owned `apply_interactive_folder_scan_task_migration` in `Database::apply_migrations`; every other version is a numbered SQL file (including `crates/core/migrations/0024_file_operation_object_binding.sql`, `0055_natural_name_sort.sql`, `0056_metadata_links_indexes_and_search.sql`, `0057_folder_metadata.sql`, `0058_folder_manual_sort.sql`, and Host migrations `0026_default_enable_ppm_and_cleanup_fake_sync.sql`, `0027_core_backup.sql`). A new migration must be (1) created as SQL unless it genuinely requires code-owned transformation, (2) declared in `crates/core/src/db/migrations.rs` (or Host registry migration table) when file-backed, (3) gated in `Database::apply_migrations` (`crates/core/src/db/mod.rs`), and (4) asserted in `tools/checks/validate_sqlite_schema.py` (`MIGRATIONS` plus `REQUIRED_TABLES`/`REQUIRED_INDEXES`).
- Some structural checks grep Rust source for implementation markers and **specific test names** (e.g. `tools/checks/validate-core-api.mjs` pins viewport-window markers in `db/mod.rs`). Renaming a guarded function/test or deleting a marked code pattern fails the check — update the check alongside the rename.

When adding an API path, plugin capability, table, or index, update the contract and the corresponding check before wiring code.

### Host-Engine Plugins and Bundled Features

- Manifest v2 has two engines. `process` = trusted native executable + framed RPC (`com.mangoo.syncthing`, `com.mangoo.ppm-decoder`; the retired `com.mangoo.fake-sync` / `crates/fake-provider` were removed). `host` = a trusted bundled feature implemented BY the Host from its plugin directory: manifest declares `host.capabilities` (`image-viewer.v1`, `todo-notes.v1`, `notebook`, `infinite-desktop`, `manga-translator`), omits `entry`/`rpc`/`integrity`/`contributions`, and may request only the Host permissions `local-files` / `file-association` / `library-data` / `system-tray` / `login-item`. The artifact is exactly `plugin.json`; compiled trust pins it with a zero executable digest (`verify_bundled_host_plugin`). Host plugins never get accounts or enter launch enumeration; enabled + granted settles to `ready` (`settle_host_engine_runtime`).
- Gate every Host service on `HostRegistry::host_capability_enabled(...)` so disabling the plugin turns the feature off. Desktop-side Host plugins reconcile through the generic `mangoo:plugins-changed` IPC fired by `broadcastPluginChange()` — no polling.
- `bundled-plugins/com.mangoo.image-viewer/` is an npm workspace (`@mangoo/plugin-image-viewer`): `src/desktop` (emitted to `dist/desktop`, imported by `main.ts`; rebuilt by the desktop `prebuild`/`pretypecheck`), `src/web` (TSX compiled into the web bundle, mounted for `#/image-viewer` / role `image-viewer`), `src/shared` (IPC contract, pure math). Plugin web code imports Host primitives ONLY via `apps/web/src/plugin-host` (`@mangoo/web/plugin-host`). Core services are `crates/core/src/api/image_viewer.rs` (path-scoped `/api/image-viewer/*`, exempt from the active-Library requirement, writes nothing) and `decode/exif.rs`. Floating viewer panels (`InfoPanel`, `FrameInspector`, etc.) must preserve frosted glass translucency over transparent/blank backdrops and reuse shared icon semantics.
- Viewer file actions (trash / rename / reveal) are limited to images directly inside folders the user opened in that viewer session (`ViewerAccessPolicy`). OS registration is per-user only (Windows HKCU via one `reg import`, Linux XDG); dev builds skip it unless `MANGOO_IMAGE_VIEWER_DEV_ASSOCIATION=1`. Preload channel names must match `src/shared/ipc.ts` (a plugin test enforces it). See `docs/superpowers/specs/2026-11-08-image-viewer-plugin.md`.
- **Plugin data is generic and synchronized.** A Host plugin that requests `library-data { access: plugin-records }` stores records through `/api/plugin-data/{pluginId}/{records,records/{id},batch,changes}` (`api/plugin_data.rs`, `db/plugin_records.rs`, migration `0040`). Each record is an ordinary sync entity (header `plugin-record.v1` + one LWW field `plugin-field.v1:<name>` per top-level field + tombstones), rebuilt by `materialize_truth` on remote apply / restore. Do not give a plugin its own database or sync path; device-local presentation state (window / screen positions) stays in the plugin's Desktop `userData` store. Gate per-plugin services on `HostRegistry::host_plugin_permission_enabled(pluginId, kind)`. A second, cross-Library **shared scope** (`/api/plugin-data/{pluginId}/shared/*`, `plugin_shared.rs`, Host migration `0023`) lives in the Host registry with `{v,t,d}` last-writer-wins fields and is reconciled with each active Library's reserved `mirror--<collection>` records, so it syncs through any Library; never write `mirror--` collections from plugin code.
- `bundled-plugins/com.mangoo.todo-notes/` (`@mangoo/plugin-todo-notes`, capability `todo-notes.v1`, activation `startup`, permissions `library-data` / `system-tray` / `login-item`) is the TODO notes window, tray icon and desktop-pinned notes (roles `todo-notes`, `todo-sticky`, `todo-notes-settings`). Notes have no Library affiliation: they live only in the shared plugin-data scope. Plugin windows re-apply their acrylic synchronously on `blur` so it stays frosted while inactive (deferring it flickers). While its tray exists `window-all-closed` does not quit; `--mangoo-background` (its login item) opens no Library window. See `docs/superpowers/specs/2026-11-15-todo-notes-plugin.md`.
- `bundled-plugins/com.mangoo.manga-translator/` (`@mangoo/plugin-manga-translator`) provides browsing-only, non-destructive manga page translation overlays, manual model download controls, and settings panels backed by Core `crates/core/src/manga_translator/` and `crates/core/src/api/manga_translator.rs`.
- `bundled-plugins/com.mangoo.notebook/` and `bundled-plugins/com.mangoo.infinite-desktop/` own the bundled notes workspace/readers and Windows infinite-desktop canvas/native window helper respectively.

### Rust Core Layout

`crates/core/src` keeps `api`, `db` (including `backup.rs` for scheduled rolling database backups and `sort_key.rs` for natural/manual sorting), `decode` (including `image_transform.rs`), `roots`, `scan`, `thumbnails`, `fsops`, `plugins`, `sync`, `manga_translator`, `watch`, and `tasks` as **modules inside one crate**. Do not pre-split them into separate workspace crates — `validate-structure.mjs` actively rejects `crates/indexer` and `crates/thumbnails`. Crate-splitting comes only after module boundaries stabilize.

`main.rs` reads `MANGOO_HOST_DB_PATH` (required), `MANGOO_LIBRARIES_DIR`, `MANGOO_CORE_ADDR`, `MANGOO_SESSION_TOKEN` (required), and `MANGOO_ALLOWED_ORIGIN`, opens the Host registry, recovers managed Library journals, starts the rolling database backup scheduler, and serves one router whose active Library runtime is switched atomically by the Core API.

### Web UI Layout

`apps/web/src` is split into `app/` (root wiring), `app-shell/` (frameless shell, titlebar, secondary window frame, overlay scrollbars, damped wheel scroll), `core/` (HTTP client, types, motion helpers, thumbnail/video session caches, query hooks), `design/` (tokens, icons, `SettingsControls`, `SearchField`, `liquid-glass/`, `overlays/`), `plugin-host/`, and `features/` (`library`, `media-grid`, `preview`, `notifications`, `file-ops`, `plugins`, `settings`, `shortcuts`, `onboarding`, `window-chrome`). The UI talks to Core via `@mangoo/core-client`; it must not import Node filesystem APIs or call raw `fetch`. Stack: TanStack Query for server state, TanStack Virtual for the grid, Zustand for UI state.

`apps/web/src/core/client.ts` and `types.ts` are thin runtime config + re-export wrappers over `@mangoo/core-client`. UI code consumes hooks (`useLibraryData`) or the wrapped client — it must not declare duplicate Core DTOs, call raw `fetch`, or read `thumbnailCacheKey` directly. Web boundary checks (`check:web`) currently use lightweight source regexes; if they start producing false positives or negatives, escalate to AST parsing rather than weakening the rules.

### Approved UI Direction

UI must follow `docs/superpowers/specs/2026-05-16-mangoo-ui-liquid-glass-design.md`: Eagle-like information architecture, frameless Electron chrome, layered acrylic frosted-glass design system, dense dark content stage. One design language applies across all screens, menus, tooltips, dialogs, inspectors, settings, plugins, and the notification center. Acrylic and frosted-glass materials live on chrome and control layers only — the media grid, preview canvas, and other heavy content surfaces stay dark and stable. Interface icons use the curated Phosphor module in `apps/web/src/design/icons.ts`; see `docs/superpowers/specs/2026-10-31-onboarding-and-icons.md`. Keep shared tokens, glass primitives, overlay geometry/blur, and controls in `apps/web/src/design/` (and exported through `packages/plugin-sdk` for plugins) rather than duplicating feature-local styles.

### Layered Glass Materials, Semantic Radii & Unified Overlay System

- **Four material families (`apps/web/src/features/settings/interfaceStyle.ts`)**:
  - **Side material (`--glass-side-*`)**: sidebars, secondary-window left rail (`sideOpacity: 0.3`, `sideStrokeOpacity: 1`, `sideOverlayColor: #080c10`).
  - **Center material (`--glass-center-*`)**: center readable panels, cards, controls (`centerOpacity: 0.8`, `centerStrokeOpacity: 1`, `centerOverlayColor: #080c10`).
  - **Dialog material (`--glass-dialog-*`)**: modal dialogs and heavy popups (`dialogBlur: 1` -> `34px`, `dialogSaturation: 1.55`, `dialogOpacity: 1`, `dialogBackdropDim: 0.52`).
  - **Menu material (`--glass-menu-*`)**: titlebar menus, context menus, submenus, compact popovers, and global tooltips (`menuOpacity: 0.6`, `menuStrokeOpacity: 0.6`, `menuOverlayColor: #080c10`), independently configurable in Settings → Appearance → 菜单材质.
- **Five semantic corner radii**: `windowCornerRadius` (`8px`, matching Windows 11 DWM), `panelCornerRadius` (`8px` -> `--radius-overlay`/`--radius-panel`/`--radius-surface`), `controlCornerRadius` (`8px` -> `--radius-control`), `contentCornerRadius` (`8px` -> `--radius-content`), and `compactCornerRadius` (`4px` -> `--radius-tight`, `--radius-micro`). Always consume these semantic CSS tokens rather than hardcoding pixel radii.
- **Regional SVG blur instead of CSS `backdrop-filter`**: `OverlayProvider` + `overlayRegionalBlur.ts` flattens `#root` (and lower overlay layers) into a single `SourceGraphic` and applies a source-clipped rounded Gaussian blur strictly inside visible overlay border boxes. Portal overlay surfaces and tooltips MUST keep `backdrop-filter: none` — Chromium's CSS `backdrop-filter` fails to flatten independent `<img>`/text chunks and triggers vertical compositing streaks over Windows Acrylic.
- **Unified Global Tooltip (`GlobalTooltipHost` + `tooltipModel.ts`)**: owns every hover and keyboard-focus hint across the app (`data-tooltip`, `data-shortcut-action`, `data-shortcut`, and intercepted `title` attributes). Renders in a portal using `--glass-menu-*` glass surface tokens, passive regional SVG blur (`placement: "above-layers"`), single thin stroke, baseline-aligned text and `<kbd>` shortcut chips, and non-linear enter/exit motion (`prefers-reduced-motion` aware). Do not create ad-hoc tooltip components or let native unstyled browser tooltips leak on interactive controls.

### Single Visible Boundary

Every control/surface shape has at most one thin visible boundary. Do not stack a base border with inset/bevel highlights, zero-blur shadow rings or an outer focus halo. Keyboard focus must remain visible by emphasizing that single boundary. The global pointer effect may illuminate the same edge, but cannot introduce a second concentric contour. Soft elevation shadows and boundaries of distinct parent/child shapes are separate concerns. Maintain this contract in shared styles and UI-design validation, not per-page overrides.

### Non-Linear Motion & Anti-Flicker Transitions

All UI transitions and preview interactions must feel fluid and never expose empty background or black-frame flashes:

- **Non-linear easing for every instantaneous change.** Every UI, layout, geometry, and visual state change — including thumbnail dimension-refresh reflows, layout/zoom/folder-mode shifts, scrubber thumb movement, hover-preview sizing/crossfades, single/double-page switches, preview open/exit shrink transitions, panel/popover reveals, and damped scroll/zoom — must use non-linear easing curves (`cubic-bezier(0.22, 1, 0.36, 1)`, `cubic-bezier(0.32, 0.72, 0, 1)`) or continuous exponential damping (`1 - exp(-dt / tau)`), never linear ramps or abrupt 1-frame snaps. Always provide a `prefers-reduced-motion: reduce` instant fallback.
- **Paint incoming before removing outgoing.** Keep the outgoing frame opaque underneath or on top until the replacement image, double-page spread, or video first frame is decoded and painted (`PreviewCanvas` outgoing stage snapshot + crossfade, `DoublePageSpreadStage` dual-slot wait-before-exit, `PreviewScrubberBar` dual-slot hover stage, `MangaScrollStage` thumbnail/placeholder underlay). Avoid simultaneous equal-opacity fades that dip combined alpha below 1 in overlapping regions.
- **No black video flashes or missing-metadata blinks.** Mount videos behind their cached thumbnail/placeholder poster at `opacity: 0` until the first decodable frame is ready (`loadeddata`/`canplay`/`requestVideoFrameCallback`). Across all three reading modes (`single`, `manga`, `double-page`), `PreviewVideo` and `StageVideoSurface` keep the `<video>` element hidden (`preview-video-decoder`) and draw decoded frames onto an opaque 2D `<canvas>` (`alpha: false`, `object-fit: cover`) so Windows DirectComposition YUV video overlays never expose dark flickering edges at 1:1 or fractional zoom. Keep inspector/metadata slots on a loading ring while dimensions are pending instead of collapsing and reappearing.
- **Unified Preview Reading Modes, Frame Stepper & Scopes.** `single`, `manga`, and `double-page` reading modes share one merged selector box in `PreviewRenderMenu` (no separate stacked boxes) with smooth cross-mode snapshot transitions (`captureStageModeSnapshot`) and session playback position memory (`videoSessionPosition.ts`). Videos and animated images share the compact `FrameStepperPanel` (`D` / `F` shortcuts, styled with main glass tokens and non-linear reveal/hide motion). Inspector scopes (`InspectorHistogram.tsx` + `histogram.ts`) provide DaVinci-style Histogram, Waveform, and Vectorscope views with non-linear layout transitions alongside image EXIF and video/audio technical metadata.

### Unified Pointer-Highlight System

All interactive affordances (tree rows, tiles, glass buttons, sliders, list rows, settings nav, the column resizer) share ONE hover highlight: a single screen-space circle centred on the cursor. There is exactly one driver and it lives in `apps/web/src/design/liquid-glass/LiquidGlassSurface.tsx`. Do not add per-element `:hover` borders/backgrounds or a second glow subsystem — that is the anti-pattern this system replaced.

- **The circle is genuinely one circle across elements.** `LiquidGlassLayer` runs a single global `pointermove → rAF → updateInteractiveAffordancePointers` pass. For each lit target it writes the cursor position in that element's **local px** (`--interactive-pointer-x/y`, can be negative/past the box) plus an on/off gate `--interactive-pointer-opacity`. Because every element uses the same cursor point + the same absolute-px radius, neighbouring rows' gradients line up into one continuous circle. The falloff lives entirely in the CSS radial gradient (`::before` fill + `::after` stroke on `[data-interactive-pointer-target="true"]` in `styles.css`), pow-curve, decaying from the centre — never a per-element uniform opacity (that flattens the circle into a vertical band).
- **Params are in `apps/web/src/features/settings/interfaceStyle.ts`** and adjustable in Settings → Appearance → 交互高光: `pointerSensingDistance` (detect/gate radius, base 80px), `pointerResponseRadius` (visible glow radius ≤ sensing), `pointerFalloff` (pow exponent, default 2.2), `haloBrightness`, `edgeHighlightBrightness`. They emit `--glass-pointer-*` CSS vars; `interfaceStyleToCssVariables` builds the gradient stop lists. Preferences sync across the main and settings OS windows via `BroadcastChannel` (`core/preferenceSync.ts`).
- **Performance is O(near-cursor), not O(all affordances).** The driver keeps a `litAffordanceTargets` Set and only writes style to targets entering/staying/leaving the ignite radius; the hundreds of off-screen virtualized rows are never touched. Rects are cached (`cachedBoundingRect`) and invalidated on scroll (capture phase), resize, and — critically — DOM mutations via a `MutationObserver` on `<body>` (folder expand/collapse grows the sidebar's own scroll container without resizing `<body>`, so a ResizeObserver alone misses it); a layout shift re-anchors the glow to the stationary cursor after a two-frame settle.
- **Opt out** of the glow with `data-pointer-glow="off"` on an element (or ancestor) — honoured in `interactiveAffordanceTargets`. Used for text-like heading buttons and the titlebar search where a rectangular hover ring reads as noise. Selection/active state keeps a distinct background fill (no border ring); the retired `--glass-pointer-x/y/opacity` surface-glow plane was fully deleted.
- **Corner anti-aliasing is a known limitation.** The `::after` stroke uses the CSS `mask-composite` gradient-border trick, which aliases at rounded corners under Electron's realtime compositor at dpr=1 (a documented Chromium behaviour — verified against Blink coordinate-space docs). Real supersampling at unchanged size is impossible on a 1:1/100% display (device-scale-factor and page-zoom are one multiplier and cancel). SVG stroke / Houdini Paint API were prototyped as cleaner alternatives but the improvement was marginal, so the mask-composite stroke stands. **CDP `Page.captureScreenshot` does NOT reflect real on-display corner AA** (it looks clean in captures, jagged on the physical screen) — verify AA-sensitive UI on the real window with the user, not from screenshots.

### Data Model Highlights

The schema separates `roots` / `folders` / `files` / `media` / `user_metadata` / `tags` / `file_tags` / `thumbs` / `thumb_blobs` / `file_operations` so multi-million-file libraries do not duplicate full paths in one wide table. `thumbs` tracks thumbnail *state* (`pending`/`queued`/`ready`/`failed`/`skipped_small`); `thumb_blobs` stores the generated WebP *bytes* as a SQLite BLOB keyed by `(file_id, profile)` — thumbnails live in the DB, not sidecar files (a legacy on-disk cache is migrated in once via `import_legacy_thumbnail_cache`). Queries must use keyset pagination, never large offsets. See `docs/architecture.md` for the full table list and required indexes.

### Thumbnail and Preview Rules

- Thumbnail profiles: `tiny` (96px), `grid` (320 short side), `retina` (640, post-MVP), `preview` (1600).
- Originals smaller than 320px short side record `skipped_small` and the UI uses the original directly, except for non-displayable formats (RAW/PSD/HEIC) which still need WebP.
- All generated thumbnails (including video posters) are WebP.
- Preview switching never blocks the UI on original decoding: show cached preview first, prefetch neighbors, decode on a background queue with interactive preemption.
- Thumbnails are stored as WebP BLOBs in `thumb_blobs` and served by `GET /api/media/{fileId}/thumbnail/blob` (1-year immutable; the client fingerprints the URL by version). A blob row exists only when state is `ready` and the file is active — every reset/disable/delete drops it in the same transaction, so a present blob is always serveable.
- Generation downscales via `DynamicImage::thumbnail_exact` (fast single-pass area-average) then WebP-encodes. There is no reduced-resolution JPEG decode in the pinned `image`/`zune-jpeg`, so do not assume one.
- **All decoding goes through the registry in `crates/core/src/decode/`**, never `image::open` directly. It is a capability-ordered responsibility chain — `ImageCrateDecoder` (JPEG/PNG/GIF/WebP/BMP/common TIFF, no subprocess) then `FfmpegDecoder` (AVIF/HEIC/HEIF/PSD/exotic TIFF, via the already-installed ffmpeg binary) — with **graceful fall-through**: a decoder that claims an extension but fails does not end the attempt, the next claiming decoder runs. The aggregate error preserves every link's text verbatim, which is what lets `classify_thumbnail_failure` still see a transient signature contributed by any one link. `no decoder handles` and `decoder unavailable` are distinct, diagnosable messages (both `permanent` — an uninstalled ffmpeg will not install itself, and marking it transient would arm the 60s retry sweep against every AVIF forever). Adding a format family means adding one decoder; do not add a C-dependency crate (no cmake/nasm available). `decode/formats.rs` is the SINGLE table of what an extension means — `scan` and `watch` both import it, having previously held byte-identical private copies that drifted (`.heic` indexed, `.heif` not).
- `GET /api/media/{fileId}/preview` is a **preview-source resolver**, not a file streamer. With no `viewportLongPx` it streams the original bytes verbatim — byte-identical to the pre-pipeline behaviour, which is a hard compatibility requirement. With a viewport it may return an adaptive downscaled WebP tier; a browser-unrenderable image returns a WebP transcode. Tiers are keyed by **longest side** (`preview_2048`, `preview_3072`, plus `preview_native` for a bounded full-size transcode), because that bounds decoded memory unconditionally and matches the preview's `fit-long-edge` mode. Originals at or below 4096px never get a tier. The `x-mangoo-preview-tier` response header names what was served. Generation **degrades rather than fails**: if a tier cannot be produced the route falls through to streaming the original, so a transient decode failure can never blank a picture that used to display. Decode runs on `spawn_blocking`, NEVER inside a `run_shared_database` closure — that closure owns the single WAL-checkpointing writer connection.
- Preview tiers cache in **`preview_blobs`**, a table separate from `thumb_blobs` under a 2 GiB LRU keyed on `(source_size, source_mtime)` for staleness. They are deliberately NOT a new `thumb_blobs` profile: that table holds ~663k rows / ~18 GB on a real library and its `CHECK` cannot be altered in place, so widening it would copy 18 GB during `apply_migrations` on app open. Note `data BLOB` is the LAST column — SQLite walks a row's overflow-page chain to reach any column after a spilled BLOB, and with `data` in the middle the eviction sweep cost 1537ms per cache miss instead of 1.27ms.
- The preview surface paints a **stable `<canvas>`** (no React `key`, so it is never remounted) from a Worker-decoded `ImageBitmap` pool. This is the fix for slow prev/next: the old path mounted a fresh `<img key={src}>` per frame, and a decoded bitmap does not transfer to a new element even with the same object URL, so every navigation paid a full-resolution main-thread decode (337ms at 16384px). Zoom/pan is unchanged — it is a CSS transform on the wrapper `.central-preview-transform`, so the canvas is just a differently-painted element of the same intrinsic size; the canvas **backing store** is the bitmap's size while its **CSS box** is the media's natural size. `ImageBitmap`s must be explicitly `.close()`d on eviction, overwrite, delete, and library switch. The pool takes 75% of the user's preview-buffer setting and the compressed-byte cache 25%. There is **no navigation lock** — `canNavigatePreview` is position-only, and `PreviewCanvas` aborts a request it outran.
- Failed thumbnails carry `thumbs.failure_kind` (`transient` | `permanent`), set by the pure `classify_thumbnail_failure` (`crates/core/src/thumbnails/mod.rs`) from the stored error text: network drops (`os error 53`, "找不到网络路径"/"网络"/`network path`), `database is locked`, and `Memory limit exceeded` are `transient`; everything else (unsupported format, corrupt file) is `permanent`. Only `transient` failures on a currently-reachable root are automatic-retry candidates — via the existing viewport `RetryFailedAndStale` priority-scope path (immediate, for what the user is browsing) and a 60s `bulk(-10)` background sweep (`spawn_transient_retry_sweep`, `crates/core/src/api/mod.rs`) that clears the backlog. `permanent` failures never auto-retry; only the user's manual `retry_task` can requeue them. Root reachability is an in-memory-only probe (`roots/reachability.rs`, `AppState.root_reachability`, `stat` on the root's own path every 30s, never persisted) exposed as `RootRecord.reachable`; an unreachable root (NAS offline) shows a `FolderX` disconnected icon in the sidebar and is skipped entirely by both retry paths — one `stat` gates the whole share so a NAS blip can't turn into a retry storm.

### Core Performance Model

These conventions keep the UI fluid on million-file libraries; preserve them when touching Core hot paths.

- **DB connections.** API write/mutating routes share one `Arc<Mutex<Database>>` (`AppState.database`). The scan worker, the watcher, and read handlers each use *separate* SQLite connections, so reads and background work do not serialize behind the write mutex. Read routes (`run_read_database`) reuse a per-blocking-thread cached connection instead of opening one per request.
- **All non-API writes go through the single `DbWriter` actor.** The thumbnail worker, scan worker, and watcher submit their commits via `writer.write_blocking(...)`; the actor is the one connection that checkpoints (PASSIVE, after each drained batch), so the WAL stays bounded. Only fsops writes stay off the actor (their own `Arc<Mutex<Database>>`), by design. A worker/watcher writing directly on its `reopen()`'d connection is the bug that let the WAL grow to 19 GB during full thumbnail generation — do not reintroduce it.
- **SQLite is tuned for regenerable data.** File-backed connections run WAL + `synchronous=NORMAL` + 64 MiB `cache_size` + 256 MiB `mmap_size` + `temp_store=MEMORY` (`configure_file_database_wal`, `db/mod.rs`). NORMAL is safe because every table is rebuildable by rescanning — keep it.
- **Thumbnail scheduling is viewport-priority.** Task priorities are `bulk(-10) < background(0) < ahead(20) < visible(30) < selected(40)`, run on Tokio blocking threads gated by per-bucket semaphores (selected=1, foreground=12, background=2). The UI POSTs `/api/thumbnails/priority-scope` (selected/visible/ahead file ids) as it scrolls; Core re-prioritizes only tasks entering that scope or already elevated above background — never the whole root.
- **No per-row work on hot paths.** Batch enqueues commit once (not per file); `list_media` computes `COUNT(*)` only on the first page (later offset windows reuse the client's retained total); the blob route does a single query. Prefer one transaction over a loop of commits, and avoid `COUNT(*)`/full-table-scan/`list_tasks()`-style whole-table loads on per-scroll or per-tile paths.

### File Operations

Mangoo maps real directories, so file ops are real:
- Default delete goes to the Windows recycle bin; permanent delete needs a second confirmation.
- Same-volume moves use rename; cross-volume uses copy+verify+delete.
- Every operation writes a row to `file_operations` for tracking.

## Anti-Patterns to Avoid

These are enforced by checks or called out in `docs/project-structure.md`:

- A separate `server/` product for Web/Docker — Web/Docker must reuse the same Core and `apps/web`.
- Electron-only feature modules that bypass the Core HTTP API.
- UI code importing `node:fs` or similar to access media.
- DTOs duplicated between desktop, web, and Core instead of flowing from the OpenAPI contract.
- SQLite schema changes without a migration + schema-check update.
- Long-running scan, decode, or file ops on the Electron main or renderer thread.
- Loading full result sets into the frontend; one unsegmented scroll container for large grids.
- Generated thumbnails or DB sidecars written inside user media folders.
- Pre-splitting `crates/media`, `crates/indexer`, `crates/thumbnails`, `crates/fsops`, `crates/plugins` before the `crates/core` modules stabilize.
- Committing benchmark output: `bench-results/`, `tools/bench/*/results/`, generated `node_modules` under `tools/bench/*` are ignored and rejected by structural checks.

## Docs to Read for Bigger Changes

- `docs/architecture.md` — full process model, data model, indexing, thumbnail, and file-op rules.
- `docs/project-structure.md` — directory ownership and what not to create yet.
- `docs/testing-strategy.md` — current test layers and the gates required before feature work.
- `docs/final-solution.md` — locked product rules (Windows first, no managed library, recycle-bin default, plugin-ready).
- `docs/superpowers/specs/2026-05-16-mangoo-ui-liquid-glass-design.md` — approved acrylic frosted-glass UI design spec.
- `docs/superpowers/plans/2026-05-16-mangoo-ui-foundation.md` — UI foundation implementation plan.
- `docs/superpowers/plans/2026-05-16-mangoo-complete-product-plan.md` — master execution order spanning UI foundation through release hardening.

### Historical Phase Summary (1–10)

This is a historical delivery record, not the current presentation contract. Current background work, file-operation history, actions, and process logs are presented only through the **Unified Notification Center** documented below.

1. **Phase 1 — App skeleton.** Electron + Vite + Axum + SQLite wired with session-token auth, exact dev CORS, durable scan-task queue, and routes/migrations under one Cargo crate.
2. **Phase 2 — Real directory browsing.** Add root, scan, populate folders/files/media, browse the real folder tree and grid, open the preview shell.
3. **Phase 3 — Thumbnails and preview.** Tiny/grid/preview pipeline, viewport-priority scheduling, neighbor prefetch, stable dark grid surface, no-layout-shift tile loading.
4. **Phase 4 — Background work and watcher.** Background scan/thumbnail queue, persistent `notify` watcher with overflow recovery, durable task state with cancel/retry semantics, recovery on Core restart.
5. **Phase 5 — Metadata, search, organizing.** Tags, ratings, favorites, notes, full-text search, filter chips, sort-by-rating, inspector metadata editing.
6. **Phase 6 — Real file operations.** Rename, move, recycle/permanent delete with validation, conflict handling, atomic DB+filesystem transactions, durable audit history and operation grouping. Its presentation is now owned by the unified center.
7. **Phase 7 — Advanced media.** Real image decoder + resizer and FFmpeg sidecar for video posters, populate `width/height/duration/codec`, graceful failure for unsupported formats.
8. **Phase 8 — Plugin manager.** Manifest discovery, enable/disable, capabilities/permissions display, plugin detail inspector. No runtime yet — registration only.
9. **Phase 9 — Web / Docker.** Headless Core mode, Basic auth, mounted roots, HTTP asset delivery, the same React app shell served as static files.
10. **Phase 10 — Release hardening.** Onboarding hero, empty states, Settings page with diagnostics, keyboard shortcuts (F2 / Delete / Shift+Delete / Ctrl+F / Esc), frameless desktop chrome with restored window state, release checklist at `docs/release-checklist.md`.

### Dev Ergonomics

- `MANGOO_AUTO_ADD_ROOT="<path>"` — Electron auto-adds the path as a root after Core is healthy.
- `MANGOO_REMOTE_DEBUG=1` — `tools/dev/run-dev.mjs` passes `--remote-debugging-port=9500` to Electron so Chrome DevTools or CDP scripts can attach. (Default is 9500, not 9222, to avoid Windows excluded TCP port ranges; override with `MANGOO_REMOTE_DEBUG_PORT`.)
- `apps/desktop/src/preload.cjs` stays CommonJS because Electron's sandboxed preload runtime requires CJS while the workspace root uses `"type": "module"`.

### Desktop Chrome Notes

- **Electron is pinned in `apps/desktop/package.json`**. Re-test drag-maximize acrylic when changing versions (Aero Snap / OS maximize can drop native acrylic if Electron regresses). The titlebar uses native `-webkit-app-region: drag`; interactive children opt out with `no-drag` / `data-no-drag`.
- **CDP screenshots don't match the physical display for anti-aliasing.** `Page.captureScreenshot` (even `fromSurface: true`) renders through a high-quality offscreen path and looks smoother than Electron's realtime GPU compositor. For AA-sensitive work (rounded-corner strokes, sub-pixel glows) verify on the real window with the user, not from screenshots. Screenshots remain reliable for layout, state, counts, and element presence.
- **Persisted zoom gotcha.** `webContents.setZoomFactor` persists per-origin in Electron's `Preferences` (userData → `partition.per_host_zoom_levels`) and survives restarts even after code reverts.

### Multi-Library & Rolling Core Backups

Desktop launches **one long-lived Host Core** configured via `MANGOO_HOST_DB_PATH` + `MANGOO_LIBRARIES_DIR`. Core owns `host.sqlite` (Library registry, managed-root identity/journals, creation/removal recovery, active context revision) and switches active Libraries atomically through `POST /api/libraries/{libraryUuid}/activate` **without restarting Core or reloading the renderer**.

- **Storage separation:** New Libraries default to `Documents/Mangoo/Libraries/<name>/` with separate `Database/` (`catalog.sqlite`) and `Files/` directories (custom DB path supported during creation with clear warning about database importance). Inactive local-only catalogs stay closed.
- **Context revision & UI:** Ordinary Web mutations pass the active context revision through `@mangoo/core-client`. `LibrarySwitcher` manages listing, activating, creating, opening, appearance editing, and removing libraries; double-clicking workspace column dividers resets column widths to defaults.
- **Scheduled rolling database backups (`crates/core/src/db/backup.rs`, Host migration `0027_core_backup.sql`):** Core performs configurable time-based rolling backups of essential database state (`DatabaseBackupSection.tsx` in Settings), with manual backup triggers and retention limits.

### Unified Notification Center

Notifications form one operation-level pipeline across every library rather than separate retired task/recent surfaces:

```text
Core library DB -> notification_operation_heads + notification_outbox
Desktop userData/notifications.sqlite -> durable all-library mirror
Preload packages/notification-contract -> typed snapshots, history, actions, and subscriptions
Web apps/web/src/features/notifications/ -> compact status, full history/actions, and local process logs
```

- **Core library DB:** `notification_operation_heads` stores the current operation head and `notification_outbox` publishes revisioned changes transactionally. Core remains authoritative for active library work; the existing file-operation audit/history endpoint stays available for migration and recovery.
- **Desktop durable mirror:** `apps/desktop/src/notification-service.ts` drains and acknowledges each library Outbox only after `userData/notifications.sqlite` persists the revision. The mirror survives library switches and desktop restarts and powers cross-library status/history; process logs remain local to the desktop session and use a bounded buffer.
- **Typed preload boundary:** renderer code uses the `packages/notification-contract` (`@mangoo/notification-contract`) bridge for compact snapshots, paged history/facets, cancel/retry actions, change subscriptions, and snapshot-plus-subscribe process logs. Do not bypass IPC with renderer-owned notification transport.
- **Web constraints & presentation:** no raw fetch for notification data, no notification polling, and no per-thumbnail notifications. Thumbnail activity is aggregated by library, while every background operation declares one logical grouping key and one presentation class (`important`, `history_only`, or `status_only`). Both `NotificationPopover` and standalone `NotificationWindow` strictly follow the unified main-window glass tokens, single thin boundary, and concise user-relevant notification wording.

#### Retired Surfaces

- **Task Center**: `retired`
- **Task Drawer**: `retired`
- **Recent Ops Panel**: `retired`
