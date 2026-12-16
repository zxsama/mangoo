# Cross-package scenarios

For daily work, choose a level in the [testing strategy](../docs/testing-strategy.md). Run the following scenarios from the repository root when the change needs their environment. Interactive checks can activate windows, change focus or move the pointer. Use a dedicated test desktop for Windows input scenarios.

| Directory | Entry point | Coverage and prerequisites |
| --- | --- | --- |
| [visual](visual/) | `npm run test:visual` | Windows layout, pointer and native backdrop. Run `node tests/visual/desktop-ui-exhaustive-interaction-sweep.mjs` for the extended interaction sweep. |
| [desktop](desktop/) | `npm run check:desktop-os-backdrop`, `npm run check:plugin-ui-desktop` | Windows capture or plugin UI. Plugin UI uses a built Web bundle and Core. |
| [desktop](desktop/) | `node tests/desktop/media-grid-regression.mjs` | Connects to a running test renderer with an indexed Library. Set `REG_PORT` to its debugging port. |
| [infinite-desktop](infinite-desktop/) | `npm run check:infinite-desktop-e2e` | Follow the [Windows workspace setup](../bundled-plugins/com.mangoo.infinite-desktop/README.md). For two clients and a Core restart without desktop input, run `node tests/infinite-desktop/workspace-lease-core.mjs` with a built debug Core. |
| [media](media/) | `node tests/media/all-file-library-desktop.mjs`, `node tests/media/file-decoder-integration.mjs`, `node tests/media/video-hover-integration.mjs`, `npx electron tests/media/web-preview-integration.mjs` | Mixed files, decoder lifecycle, video playback and isolated web navigation. Build Desktop before running the web preview scenario. Use a built Core and the corresponding media tools. |
| [notebook](notebook/) | `node tests/notebook/notebook-desktop.mjs`, `node tests/notebook/notebook-readers.mjs <fixture-directory>` | The [notebook guide](../bundled-plugins/com.mangoo.notebook/README.md) covers build steps and Office fixtures. The desktop run includes reading layout. |
| [sync](sync/) | `npm run check:sync-integration` | Managed bootstrap, recovery, convergence and the Host fault matrix. |
| [sync](sync/) | `npm run check:sync-syncthing` | Three isolated Core instances check publication, bidirectional updates and a fresh restore. Set `MANGOO_SYNCTHING_BINARY` to test two dedicated loopback peers. With built Web and Desktop, `node tests/sync/syncthing-integration.mjs --desktop` drives first-run restore. |
| [sync](sync/) | `npm run check:sync-release` | [Clean-commit qualification](../docs/sync-operations.md) with Docker, platform evidence and large transfers. |

Keep launch and evidence helpers shared by scenarios and benchmarks in [support](support/). Generated media, profiles, logs and captures go under ignored output paths such as `.tmp/visual-check/`. The fast tier runs isolated helper tests without launching these scenarios.

## Other test locations

- [Web tests](../apps/web/tests/) use `unit/`, `integration/` and shared `fixtures/`. Shell, package and plugin tests live with their owners.
- Rust unit tests share their source modules. Each crate's `tests/` directory holds integration tests.
- [Repository checks](../tools/checks/README.md) cover structure, contracts, database schema and UI boundaries.
- [Benchmarks](../tools/bench/) include the root `bench:*` commands. [Browsing benchmarks](../tools/bench/browsing/) use real media or an existing renderer. Set the input paths and ports documented in each driver.
