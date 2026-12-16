# Sync Operations Runbook

Mangoo synchronization moves immutable events, checkpoints, manifests and media
objects. It does not copy a live SQLite database or its WAL, and it is not a
backup replacement. Keep an independent backup of source media and exported
metadata.

## Syncthing 文件夹同步

1. 参照 [Syncthing 入门指南](https://docs.syncthing.net/intro/getting-started.html) 配对两台设备，单独共享一个「发送与接收」文件夹。两端的本机路径可以不同。仅与可信设备共享，文件夹中的对象包含可恢复的文件内容和资料。
2. 在两端分别打开 Mangoo 的「插件 → Syncthing 文件夹同步」，启用插件并查看授权范围。选择上一步的本机目录，保存。Web 模式填写运行 Core 的服务器路径。
3. 在有原文件的设备上选择「启用同步」，核对资源库名后点击「开始同步」。同步目录、原文件夹和数据库目录必须分开。请保留独立备份。
4. 在另一台设备点击「打开已有资源库 → 从同步目录恢复…」，或进入同一个插件。等待「从共享目录恢复」出现资源库，点击「选择位置…」。指定已存在的空目录，核对下方每个原文件夹的目标路径，确认后开始恢复。恢复笔记库时，两端需要启用笔记库插件。
5. 目录就绪后点击「打开资源库」。文件可能仍在传输。收发是否完成可以在 [Syncthing 状态界面](https://docs.syncthing.net/users/syncing.html) 中核对。

Mangoo 使用服务进程读取和写入 `MangooSync/v1` 下的不可变对象。配对和文件传输由设备上的 Syncthing 负责。插件不读取 Syncthing 管理密钥，不创建配对，不改动共享设置。每端的临时上传、到达顺序索引、运行中的 SQLite、WAL 和自动缩略图留在本机。请勿把数据库目录直接交给 Syncthing，也不要手工改名或删除传输对象。

自定义封面随文件的资料同步，取消自定义封面也会传到其他设备。封面使用最长边 640 像素、最大 128 KiB 的静态 WebP，内容过大时会等比缩小。原文件不受影响。自动生成的预览和临时缓存可以在各设备重新生成。

另一端修改了已同步的文件时，Mangoo 会核对本机文件身份、完整内容与版本关系。只有本机仍保留已确认的旧版本时才自动更新。出现同名冲突时，先将本机版本复制到资源库外核对，确认需要接收远端版本后再移开同名文件。同步会自动重试。若写入时有其他程序占用了目标名称，原文件可能保留在同目录下的 `mangoo-recovered-…` 中，请先核对内容。

打开插件面板里的「查看冲突明细」核对待处理的项目。当前资源库的文件可在桌面端点击「定位文件」。若不同设备分别编辑了同一文件，请先在各设备备份本机版本。等参与编辑的设备都看到冲突后，在其中一端合并修改、保存并重新扫描目录。其他设备收到新版本后会重新核验并清除已解决的提示。

「暂停」暂停此库在 Mangoo 的工作，Syncthing 仍可以接收文件。「断开」先完成待发布的变更，保留本机文件和共享目录中的数据。更换目录前核对将暂停的资源库。若另一端没有出现资源库，检查两台设备的共享目录是否对应、共享服务是否已完成传输、两边插件是否运行、接收端是否已经登记了同一个库。

### 本机验证

默认执行 `npm run check:sync-syncthing`，三个隔离的 Core 实例会使用同一个临时共享目录。若设置 `MANGOO_SYNCTHING_BINARY` 指向本机 Syncthing 可执行文件，测试会启动两个仅在本机互连的独立进程，为前两端分别创建共享目录。第三个 Core 从第一端已更新的共享目录恢复，核对来自两端的文件、子目录、收藏、评分、备注及自定义封面重置。测试还会分别修改同一文件，验证各端原文得到保留、冲突只计一次、合并保存后各端内容一致。构建桌面端和 Web 后执行 `node tests/sync/syncthing-integration.mjs --desktop` 还会通过首次启动界面恢复第二端，并检查冲突面板。

## Release gates

Run these from a clean commit:

```powershell
npm run check:sync-release
```

For development, run `npm run check:sync-integration` or the relevant
[focused check](testing-strategy.md). The release script collects its own
renderer evidence on Windows. Standalone local measurements lack the archive
identity required by the release benchmark.

Raw data is written to the ignored `.tmp/sync-release/<run-id>/` directory.
`check:sync-release` archives `HEAD`, hashes the archive, extracts it into an
ordinary directory and runs the gates there. A dirty diagnostic run can be
requested with `--allow-dirty`, but it cannot satisfy the immutable-tree row.
Docker/Linux remains a required independent Host row. Docker qualification
includes two separate containers sharing only the evidence volume and proving
Host, active Library, capture, and Provider object persistence. The Host fault
matrix has 16 generic cases; an unavailable daemon or missing required evidence
keeps the release result nonzero.

OneDrive's four vendor fault groups, emulator process checks, Personal/Business
Graph canaries and four product OAuth evidence rows moved to its independent
[authorization and release guide](../../Mangoo_OneDriveSync/docs/authorization-and-release.md).
Run those gates in the plugin repository for a release that includes its
artifact. Missing plugin evidence remains `blocked`, and transport tokens or
local emulators cannot substitute for product authorization evidence. Earlier
combined reports retain their original scope as described in the
[extraction note](onedrive-extraction.md).

## Enable and rollout

Promote one stage at a time:

1. Deploy schema with synchronization dormant.
2. Enable local shadow capture and compare event/frontier counts after reopen.
3. Enable the bundled fake Provider and perform a fresh-root restore.
4. Explicitly include and enable the selected production Provider for one device,
   then compare vector, projection and content hashes.
5. Restore a fresh second device and wait for catalog-ready plus complete media.
6. Enable writes on both devices and verify deterministic conflict convergence.
7. Enable multiple Libraries only after fairness and browse/search/thumbnail gates pass.

Every stage requires a fresh-root restore. Stop promotion on a digest mismatch,
repeating retry loop, unexplained conflict, performance regression or missing
platform evidence.

## Pause, retry and diagnostics

- Pause stops new transport turns. Local edits remain durable and queued.
- Resume or Sync now wakes the scheduler; it does not discard cursors or receipts.
- Retry is appropriate for transient network, throttle and Provider failures.
- `authorization-required` requires a new OAuth authorization. Do not repeatedly retry it.
- Export diagnostics from Library Sync settings. Exports redact bearer tokens,
  upload URLs and secret material; keep the raw release directory private.
- Compare binding epoch and transport generation before acting on old logs.

## Unbind and reconnect

Unbind uses a plan/commit sequence. It fences the active generation, reconciles
observable remote receipts, and then returns the Library to `local-only`.
Remote immutable objects and other devices are never deleted. A reconnect is
an explicit three-way decision and creates a new binding epoch; old-epoch work
must not be replayed automatically.

Before account sign-out or account switching, pause affected Libraries. An
empty AppFolder is not proof that remote content was deleted. Rebind only after
the account and remote Library identity are confirmed.

## Restore

Restore preflight validates the selected managed root before writing. Before
`catalog-ready`, cancellation may discard the staging Catalog. After
`catalog-ready`, the local Library exists and cancellation becomes pause/unbind.
Original media is automatically queued; thumbnails, previews and FTS are local,
regenerable data and are never downloaded as sync truth.

## Rollback

Rollback is forward-disable only:

1. Pause the affected Library or globally disable scheduling.
2. Preserve schema, UUIDs, outbox, inbox, conflicts, publication intents,
   checkpoints, local media and remote immutable objects.
3. Export redacted diagnostics and record the last verified vector.
4. Fix or replace the Provider, then retry or explicitly reconnect.

Never downgrade the schema, delete remote objects as rollback, copy an active
SQLite/WAL pair, or clear durable receipts to force a resend.
