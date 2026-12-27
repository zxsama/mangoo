# Testing strategy

Run from the repository root after `npm ci`. Pick **one** cumulative level for the change. During iteration, a single relevant test is enough. Documentation-only edits need a link or command check where appropriate.

| Level | Command | Coverage and cost |
| --- | --- | --- |
| Fast feedback | `npm run test:fast` | Structure, API, package and UI boundaries, tool self-tests, SQLite migrations, Core client tests and Web logic. Uses Node and Python. No Electron, Cargo or TypeScript build. |
| TypeScript and plugins | `npm run test:node` | Fast level plus typechecks, SDK, plugin artifacts, built-in plugins and Desktop process tests. Builds client and Host plugin outputs once. No Electron or Cargo. |
| Full verification | `npm test` | Node level plus Web integration, Rust formatting, debug plugin staging and workspace tests. Required for broad or release-facing changes. |
| Scenario checks | Choose below | Real windows, external processes, high-volume workloads and release evidence run explicitly when the change calls for them. |

Use a recent Node 22 with TypeScript stripping, npm 10 and Python 3 on PATH. Full verification needs Electron, FFmpeg for video fixture generation, the platform build tools, Cargo, rustc and rustfmt. Rust verification also searches `CARGO_HOME/bin` or `~/.cargo/bin`. A missing tool fails its level. A lower level passing qualifies only that level.

### Reading results

The root runner prints phase times. A failing phase returns a nonzero status, prints a diagnostic excerpt and keeps its full log under `.tmp/test-results/`. Successful phases discard their logs. Use `npm.cmd test -- --verbose` on Windows for live output or `npm.cmd test -- --serial` to isolate resource contention. Other shells can use `npm` in place of `npm.cmd`. Serial mode orders phases. Each underlying suite still controls its workers.

Web logic uses at most four workers. Web integration files run one at a time because they share renderer resources. The full gate can run Rust alongside Web integration. Renderer tests use transparent, non-activating windows with controlled page focus where keyboard interaction is needed. Native activation and compositing require the Windows scenario below.

## Choose a focused check

| Change | Smallest useful check | Additional coverage |
| --- | --- | --- |
| Repository layout or test commands | `npm run check:structure` | Update `docs/project-structure.md` and `tools/checks/validate-structure.mjs` together. |
| HTTP contract or client | `npm run check:core-api`, `npm run check:core-client` | Start in OpenAPI and run the affected Core route tests. |
| SQLite or Rust behavior | `npm run check:schema` or `cargo test -p mangoo-core <filter>` | Check the filter executed tests. Use `npm run check:rust` for cross-module changes. Add a numbered migration and upgrade assertions for schema changes. |
| Web logic or mounted interaction | `npm run test:web:unit` or `npm run test:web:integration` | `npm run check:web` covers types, boundaries and both groups. |
| Desktop process, IPC or notifications | `npm run check:desktop` or `npm run check:notification-contract` | Include the affected Web consumers for shared changes. |
| Plugin packaging or behavior | `npm run check:plugin-artifacts`, `check:plugin-sdk` or the matching `check:plugin-*` script | Test plugin manifests against `contracts/plugins/manifest.schema.json`. Notebook renderer tests live in Web. |
| Windows shell, materials or pointer behavior | `check:web`, `check:desktop`, `check:ui-design` and `npm run test:visual` | The visual harness opens real windows, captures the OS backdrop and writes to `.tmp/visual-check/`. For layout and popup changes also exercise layout switching, preview return, subfolders and popup layering. |
| Sync, native integrations or performance | Use the [scenario index](../tests/README.md) | Run only the relevant scenarios. Record inputs, platform and measurements for comparisons. |

For one Web test, run this from the repository root, replacing the filename as needed.

```powershell
Push-Location apps/web
try { node --experimental-strip-types --test tests/unit/icons.test.mts } finally { Pop-Location }
```

## Real media benchmarks

Choose a controlled media tree and set `MANGOO_BENCH_ROOT` in the current shell. The real-media drivers stop if the directory is missing or unavailable. Each driver can override the shared setting.

| Driver under `tools/bench/` | Override |
| --- | --- |
| `browsing/real-load-test.mts` and `browsing/real-hot-loop-test.mts` | `MANGOO_REAL_LOAD_ROOT` |
| `browsing/desktop-interaction-test.mjs` | `MANGOO_INTERACTION_ROOT` |
| `browsing/large-library-desktop-sweep.mjs` and `thumbnail/persistent_cache_pressure_harness.mjs` | `MANGOO_BROWSE_SWEEP_ROOT` |

The sweep resets its scratch directory by default. Use `MANGOO_BROWSE_SWEEP_DATA_DIR` only for a disposable directory outside the source tree and media tree. Earlier sweep environment variables remain supported.

Before sharing results, review screenshots and reports for private media or file names. Run `npm run check:privacy` after copying a report into the repository. The check excludes ignored local data and does not inspect image pixels.

## Adding or retiring tests

- Put behavioral coverage beside its owner. A small reproducible case should fail before the fix and assert an observable result. Reserve source checks for boundaries that cannot be exercised directly.
- Put Web `*.test.mts` files in `apps/web/tests/unit/` for logic or `apps/web/tests/integration/` for renderer, server or process tests. The runner assigns the suite by directory and rejects unassigned files. Keep mixed files in integration until their pure cases are separated. Shared renderer pages live in `fixtures/`.
- Put cross-package scenarios under `tests/<area>/` and register the command and prerequisites in the [scenario index](../tests/README.md). Keep reusable launch and evidence helpers in `tests/support/`. Only the isolated `*.test.mjs` self-tests in `support/` and `visual/` run in the fast tier.
- Keep fast checks local and deterministic. Use generated fixtures, isolated profiles and OS-assigned ports. Close connections, workers and servers before removing only the run's own temporary data. Wait for observable state with a deadline. Preserve assertion failures and useful diagnostics.
- Keep large workloads in `tools/bench/` or explicitly named Rust scenarios. Run ignored Rust tests individually with their documented environment. Some are child-process entry points. Never enable them all as a routine check.
- When retiring a feature, check its owning code, replacement coverage, fixtures, package scripts and active documentation together. Keep regression checks for supported behavior. Do not bypass a failure with a retry, a looser expectation or a missing-fixture skip.

## Release ownership

`npm run check:sync-release` verifies an archived clean commit and runs `npm test` inside it. It also runs the Host fault matrix, renderer, native Windows evidence where applicable, large transfers and Docker/Linux checks. See the [release checklist](release-checklist.md) and [sync runbook](sync-operations.md).

Mangoo owns the generic runtime and 16 Host fault cases (using the bundled Syncthing Provider and test harnesses). Vendor-specific process tests, four vendor fault groups, artifact, benchmark and live release evidence belong to [Mangoo_OneDriveSync](../../Mangoo_OneDriveSync/README.md). See the [extraction note](onedrive-extraction.md) for the live-account requirements.
