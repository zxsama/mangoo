# Project Structure

## External Provider ownership

The bundled Providers include the local Syncthing folder adapter and the fake
conformance process. The shared [plugin panel](plugin-panels.md) supports the
declared folder permission and leaves device pairing to Syncthing. OneDrive source,
manifest template, emulator and release checks live in the independent
[`Mangoo_OneDriveSync` repository](../../Mangoo_OneDriveSync/README.md).
Mangoo retains the generic plugin runtime, configuration/authentication UI,
Secret Broker and synchronization engine. OneDrive-specific settings, restore,
enrollment and folder-management views are delivered inside the independent
plugin artifact, not imported by Host. See the
[extraction and compatibility note](onedrive-extraction.md).

Mangoo uses a contract-first monorepo so the desktop shell, reusable Web UI, Rust Core, database schema, plugin protocol, and tests do not drift apart.

## Top-Level Layout

```text
apps/
  desktop/          Electron shell and Windows desktop adapter.
    tests/          Shell, process and bridge tests.
  web/              React UI reused by desktop and future Web/Docker.
    src/design/overlays/ Shared overlay geometry, stack, focus, material, menu, dialog, and field primitives.
    tests/
      unit/         Fast logic and source-boundary tests.
      integration/  Serial renderer, server and process tests.
      fixtures/     Shared renderer pages and helpers.
contracts/
  core-api/         HTTP API contract shared by UI, desktop, Core, and tests.
  plugins/          Plugin manifest and permission contracts.
bundled-plugins/    Built-in Host plugins, decoder and sync Provider manifests.
crates/
  core/             Rust Core service binary and Phase 1 backend modules.
    tests/           Cross-process Core integration and fault tests.
  provider-wire/    Framing, stream credit and digest checks shared by process providers.
  syncthing-provider/    Local immutable store and private arrival index for Syncthing.
  fake-provider/    Scriptable framed-process sync Provider used by conformance and benchmarks.
packages/
  core-client/      Generated-package boundary for the TypeScript Core API client.
  notification-contract/ Shared type-only Desktop/Web notification IPC contract.
  plugin-sdk/       Versioned plugin UI bridge, public DTOs and canonical design primitive packaging.
docs/               Product, architecture, decisions, benchmark reports.
tests/
  desktop/          Desktop capture, plugin UI and live media-grid checks.
  infinite-desktop/ Windows workspace, helper and lease scenarios.
  media/            File browsing, decoding and video playback.
  notebook/         Editor and reader scenarios, including Office fixtures.
  support/          Desktop launch and evidence helpers shared with benchmarks.
  sync/             Integration, fault matrix and clean-commit release checks.
  visual/           Windows visual regression, interaction sweep and diagnostics.
tools/
  bench/            Reproducible performance benchmarks and generated-data tools.
    browsing/       Real-library load, scrolling and thumbnail latency benchmarks.
  build/            Packaging and source asset generators.
  checks/           Test runner and fast repository checks.
  dev/              Development entry points and reusable local launch helpers.
```

## Ownership Rules

- `apps/desktop` owns only desktop concerns: window lifecycle, native dialogs, session token handoff, starting/stopping Core, and desktop-only adapters.
- `apps/web` owns presentation and interaction only. It does not read or mutate the filesystem directly.
- `contracts` owns cross-process boundaries. API paths, DTO names, plugin manifest fields, and permissions start here before implementation.
- `crates/core` composes API, database, queues, tasks, and service lifecycle. During Phase 1, `api`, `db`, `roots`, `scan`, `thumbnails`, `fsops`, and `plugins` live as modules inside this crate.
- `crates/core/src/plugins/runtime` owns verified plugin process launch, framed RPC/binary streams, provider adaptation, and supervision. `crates/core/tests` exercises real child-process and process-tree faults rather than replacing those boundaries with mocks.
- `bundled-plugins/com.mangoo.syncthing` declares the folder permission and setup fields. The process in `crates/syncthing-provider` stores transfer objects under the chosen folder and keeps its disposable index and uploads in local plugin state.
- `crates/fake-provider` implements the portable child-process conformance target. `bundled-plugins` supplies its manifest template; `tools/build/build-bundled-plugins.mjs` produces the executable bundle and exact build-time trust hash under Cargo's target directory.
- `bundled-plugins/com.mangoo.notebook/` includes the notebook Host plugin manifest and editor.
- `bundled-plugins/com.mangoo.infinite-desktop/` owns the Windows workspace, canvas layout, launcher targets, desktop session bridge and native window helper. Its Windows fixture and isolated Electron acceptance harness exercise real external windows.
- A notebook Library uses a v3 disk marker, a v2 cloud descriptor, `kind: "notes"`, and an empty content-root list. Media libraries retain the v2 marker and v1 cloud descriptor. Its catalog carries documents and collected attachments through the Library sync protocol. Notebook checkpoints larger than 4 MiB travel as immutable SHA-256-addressed parts and a verified index. When the list of parts fills a page, the checkpoint uses independently fetched index pages. Reassembly validates each part and the complete file on temporary storage. The logical catalog and history still require memory for verification.
- `tools/build/plugin-artifacts.mjs` validates explicitly selected external artifacts for the current platform. `build-bundled-plugins.mjs --external-plugin <artifact-root>` stages them and updates compiled trust; Core must be rebuilt after this selection. `tools/dev/run-prod.mjs --external-plugin <artifact-root>` carries the selection through the packaged launch in the required build order.
- Future Rust crates should be split out only after the module boundaries are stable and tests show real separation pressure.
- `packages/core-client` owns the TypeScript Core API client/types boundary as `@mangoo/core-client`. Browser consumers use the source export; Node/Electron consumers use the compiled `@mangoo/core-client/node` export produced by its build script. Phase 1 keeps a hand-maintained generated-output placeholder aligned by a fast contract check until full generator output replaces it.
- `packages/notification-contract` owns the type-only notification, process-log, and preload bridge DTOs shared by Desktop and Web. It reuses generated Core operation types and has no runtime Node dependency.
- `packages/plugin-sdk` builds an independently consumable versioned SDK tarball. Plugin authors consume this artifact, never sibling Host source paths. Its generic design exports are built from the canonical Host sources, and it contains no feature panels or sync workflows. `npm run check:plugin-sdk` verifies the package and bridge.
- `apps/web/src/features/plugins/PluginContributionsSlot.tsx` and `PluginView.tsx` own generic extension locations and isolated view lifecycle; `pluginUiBridge.ts` owns restricted method dispatch. Installed package contributions provide view titles and contents. Host never chooses a built-in sync component based on plugin availability.
- `tools/bench` is for heavier performance experiments. It may generate large ignored artifacts.
- `tools/bench/file-decoder-resources.mjs` and its PowerShell monitor compare Windows Core/decoder memory for fixed-pixel inputs of different lengths and verify process exit after disable, using isolated fixture Libraries.
- `tools/checks/run-tests.mjs` selects the cumulative [test levels](testing-strategy.md). `apps/web/tests/run-tests.mjs` discovers Web tests by directory. The [scenario index](../tests/README.md) lists environment requirements for cross-package checks. Visual runs write logs, profiles, generated media and screenshots to `.tmp/visual-check/`.
- `tests/media/all-file-library-desktop.mjs` validates the real mixed-file Library, four layouts, static fallback and accountless decoder enable/disable through Desktop. `video-hover-integration.mjs` verifies native video playback with bounded Core Range reads. Both write isolated evidence under `.tmp/`.
- `tests/media/file-decoder-integration.mjs` exercises real P3/P6 bytes through the Core task/preview pipeline, decoder lifecycle, cached images and source changes without configuring an account.
- `tests/sync/sync-integration.mjs` and `sync-fault-matrix.mjs` aggregate
  production sync correctness/fault evidence, including 16 Host fault cases.
  `sync-release.mjs` owns clean
  `git archive` platform qualification and fail-closed external rows.
- `tools/bench/sync-integration-bench.mjs` owns million-scale, media-inventory
  and physical large-transfer measurements. `renderer-sync-performance.mjs`
  records paired frame evidence from the real Electron renderer.
- `tests/desktop/desktop-os-backdrop.mjs` captures Windows compositor evidence for release verification. `tools/checks/sync-legacy-absence.mjs` checks for retired Library selectors and root adoption branches. Release runs store evidence under `.tmp/sync-release/` by default.

## Unified Notification Center Modules

- `crates/core/src/db/notification_outbox.rs` and migration `0021_notification_outbox.sql` own each library DB's operation heads, revisioned Outbox, acknowledgements, and the `file_operations.operation_group_id` grouping link. Core audit endpoints remain available for legacy migration and operation history.
- `apps/desktop/src/notification-service.ts` owns Outbox synchronization, cross-library snapshots, history/actions, and degraded fallback behavior. `notification-store.ts` plus `notification-store-worker.ts` own the durable `userData/notifications.sqlite` mirror; `process-log-buffer.ts` owns bounded local process logs.
- `apps/desktop/src/notification-ipc.ts`, `notification-ipc-channels.cjs`, and `preload.cjs` expose the narrow typed renderer boundary. Shared DTOs and bridge signatures belong in `packages/notification-contract`, not in Desktop or Web copies.
- `apps/desktop/src/plugin-notification-views.ts` validates generic notification contribution metadata and view intents. The restricted notification window uses list/open IPC; plugin-owned content opens through the existing plugin window and isolated view bridge, without exposing Core credentials to notifications.
- `apps/web/src/features/notifications/` owns the compact notification popover, standalone status/history/process-log window, presentation models, and subscriptions. It consumes preload snapshots/actions only: no raw notification fetch, polling loop, or per-thumbnail event rows.
- Every future background task must declare a stable logical grouping key and a presentation class (`important`, `history_only`, or `status_only`) before it enters the notification pipeline. One logical operation may update its head many times, but it must not fan out into notification spam.

## What Not To Create Yet

- Do not create a separate `server/` product for Web/Docker. Web/Docker must reuse Core and `apps/web`.
- Do not create feature-specific Electron modules that bypass Core API.
- Do not create a plugin marketplace or browser extension implementation in Phase 1.
- Do not pre-split `crates/media`, `crates/indexer`, `crates/thumbnails`, `crates/fsops`, or `crates/plugins` as separate Cargo packages before the `crates/core` module boundaries stabilize.
- Do not create thumbnail pack storage until hash-sharded file cache pressure is measured in the integrated app.
- Do not create large generated data outside ignored benchmark/cache directories.

## Contract Placement

- Core API: `contracts/core-api/openapi.yaml`
- Plugin manifest: `contracts/plugins/manifest.schema.json`
- Per-Library catalog SQLite migrations: `crates/core/migrations/`
- Host Registry SQLite migrations: `crates/core/host_migrations/`; `host.sqlite` owns Library UUIDs, managed-root bindings, active context revision, account-root Provider cursors and validated remote-Library discovery inventory, and creation/removal journals, while inactive local-only catalogs stay closed.
- Immutable Library discovery: `crates/core/src/sync/descriptor.rs` owns descriptor/checkpoint integrity and causal evidence. Core selects validated `descriptors/<sha256>.json` snapshots while retaining the fixed `library-descriptor` seed; Host migration `0018_descriptor_snapshots.sql` persists causal heads and exact restore-object identity. Providers enumerate opaque candidates, not business-state winners.
- Phase-level implementation notes: `docs/implementation-roadmap.md`
- Performance benchmark results: `docs/performance-results/`
- Managed-Library lifecycle/load harness boundary: `tools/dev/managed-library-harness.mjs`; the reproducible AC15 baseline driver is `tools/bench/managed-library-lifecycle-bench.mjs`.

## Anti-Patterns

- UI importing Node filesystem APIs to access media files.
- API DTOs duplicated independently in desktop, web, and Core.
- SQLite schema changes without a migration and a schema validation test.
- Long-running scan, decode, or file-operation work inside Electron main or renderer.
- Full result sets loaded into frontend memory.
- One unsegmented scroll container for multi-million-item views.
- Generated thumbnails or database sidecars written inside user media folders.
