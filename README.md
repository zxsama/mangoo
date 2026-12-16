# Mangoo

<img src="apps/web/public/favicon.svg" alt="Mangoo" width="96" height="96" />

Windows-first local media browser and manager for existing folders.

Current phase: Phase 1 skeleton. The repository is contract-first so the Electron desktop shell, reusable React UI, Rust Core, SQLite schema, plugin protocol, and tests stay aligned.

Mangoo uses the `@mangoo/*` packages, `MANGOO_*` configuration and its own storage identity. Desktop launchers keep Host state in `.data/mangoo/host`; new Libraries default to `Documents/Mangoo/Libraries/<name>/`, with separate `Database` and `Files` directories. Existing profiles and Libraries from the previous product identity are not migrated.

## Unified Notification Center

Mangoo includes a persistent all-library notification center with aggregated task progress and local process logs. Notification history survives library switches and desktop restarts while active work remains grouped into concise operation-level status.

### Capabilities

- **Scope**: `all-library-persistent`
- **Progress**: `aggregated-logical-task-progress`
- **Logs**: `local-process-logs`

## Start Here

Both Windows launchers require Node.js, npm, and the Rust MSVC toolchain with Visual Studio C++ Build Tools. They check installed packages and workspace links against `package-lock.json` before starting. Missing or outdated dependencies trigger `npm ci --include=dev` from the repository root. Matching installations are reused. The same check runs for `npm run dev` on Windows.

- `start-desktop.cmd` starts the development app with hot reload.
- `start-desktop-prod.bat` builds and opens the packaged app. The first build also downloads the Electron runtime if it is missing.

- [浏览文件、筛选与预览](docs/library-browsing.md)
- [Syncthing 文件夹同步](docs/sync-operations.md#syncthing-文件夹同步)
- [Docs index](docs/README.md)
- [Final solution](docs/final-solution.md)
- [Project structure](docs/project-structure.md)
- [Testing strategy](docs/testing-strategy.md)

## Optional process plugins

Mangoo ships a [shared-folder Provider for Syncthing](docs/sync-operations.md#syncthing-文件夹同步)
and a fake Provider for development and conformance. Syncthing runs separately
on each device. OneDrive Sync is maintained in the independent
[`Mangoo_OneDriveSync` repository](../Mangoo_OneDriveSync/README.md).

To include an independently built plugin in a packaged Windows launch, select
its artifact directory explicitly:

```powershell
node tools/dev/run-prod.mjs --external-plugin '<artifact-root>'
```

The artifact directory contains `plugin.json` and its platform executable.
The build validates and stages the artifact, generates exact executable trust,
then rebuilds Core before packaging. This is an explicit build-time selection;
copying a manifest into a running installation cannot grant executable trust.
See [plugin ownership and extraction](docs/onedrive-extraction.md) for the
separate build step and retained compatibility boundaries.

## Verification

Run the smallest check that covers your change. Each broader level includes the preceding one.

```text
npm run test:fast    # Contracts, schema, boundaries, tools, client and Web logic
npm run test:node    # Adds types, SDK, plugins and Desktop process tests
npm test             # Adds Web integration, Rust formatting and workspace tests
```

The first two levels run without Electron or Rust. Windows desktop appearance changes also need `npm run test:visual`, which opens real windows. See the [testing strategy](docs/testing-strategy.md) for focused runs, failure logs and release checks.

Run `npm run check:privacy` to check source files, tests and reports for local paths and credentials before sharing. This check also runs in the fast level. Use relative paths and synthetic examples in the repository. Keep real media and raw diagnostics outside the files you share.
