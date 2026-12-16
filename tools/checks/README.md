# Repository checks

From the repository root, choose one [test level](../../docs/testing-strategy.md). `run-tests.mjs` runs fast checks first and adds the selected type, plugin, renderer and Rust suites. Use the [scenario index](../../tests/README.md) for desktop interaction, sync and release runs.

| Boundary | Verification |
| --- | --- |
| File and path privacy | `npm run check:privacy` |
| Project directories and script entry points | `npm run check:structure` |
| OpenAPI, Core routes and generated client | `npm run check:core-api` and `npm run check:core-client` |
| Notification snapshots and shared types | `npm run check:notification-contract` |
| Plugin manifest fixtures and packaging | `npm run check:plugin-artifacts` |
| SQLite migrations, constraints and query plans | `npm run check:schema` |
| Desktop, Web and UI design | `npm run check:desktop`, `npm run check:web` and `npm run check:ui-design` |

Keep `validate-*.mjs` fast and deterministic. The runner discovers them automatically. Add behavior tests to the owning package or Core module when a contract changes.

The privacy check reads tracked files and non-ignored new files, including documentation, tests and benchmark results. It reports a relative location and category without quoting the matched content. Sensitive filenames are replaced by a short identifier. Keep real media, user profiles, databases and diagnostics in ignored storage. Use portable paths, reserved example domains and synthetic fixtures in tracked files. It also checks the staged version of a partially staged file. It does not rewrite commit history or remove local data.
