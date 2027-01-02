# pi-workspace-sync

pi 工作状态同步（对象同步层）：把 `~/.pi/agent` 及周边运行态中 git 装不下的进度抽成类型对象，
按设备命名空间做离线增量同步，并在另一台设备上重建可用视图。它不是实时转发/接力工具——实时控制面归 pi-hub。

分发形态：**单一 git 仓 + 单一 npm 包 `pi-workspace-sync`**，CLI 名 `pws`（长别名 `pi-workspace-sync`）。
内部仍按职责分目录，但不再拆分子仓/子包。

只想在另一台机器续聊？先评估 [@brglng/pi-session-sync 0.6.1](https://www.npmjs.com/package/@brglng/pi-session-sync/v/0.6.1)（双向同步会话与任务文件，可能传播删除）或 [@singh-gur/pi-session-sync 0.2.1](https://www.npmjs.com/package/@singh-gur/pi-session-sync/v/0.2.1)（手选会话，通过私有 Git 仓库传输）。两者都处理会话原文，先用独立目录和合成会话试跑，勿把原文放进本工具的数据仓。要跨设备查看任务、租约和会话索引，且不写回宿主，才用 `pws`。

## 目录布局

| 目录 | 角色 |
|---|---|
| `src/protocol/` | 零依赖契约：配置/对象/状态 schema 与校验 |
| `src/adapters/` | pi 存储面只读适配层（7 adapter + 脱敏 + 只读扫描/SQLite） |
| `src/core/` | 核心逻辑：配置/锁/对象同步引擎/发布/命令实现 |
| `bin/pws.mjs` | 唯一 CLI 入口（bin `pws` / `pi-workspace-sync`） |
| `test/` | node:test 单元/契约/加固测试 |
| `docs/`、`scripts/` | 设计文档与零硬编码门禁 |

## 安装与使用

```bash
npm i -g pi-workspace-sync@latest
pws --help
pws init                                  # 生成 ~/.config/pi-workspace-sync/config.toml + 数据仓 + device.id/epoch（不联网）
pws init --install --dry-run              # 打印 pws-*.timer systemd 单元模板
pws doctor --json                         # 打印有效配置、来源、路径与体检项
pws status                                # 本机同步水位 + 数据仓各设备 object/manifest 计数 + 本机 views/冲突清单（纯本地）
pws sync                                  # 跑 adapter → 对象 → 本机重建 views → git publish（可 --no-net/--pull-only/--push-only）
pws export / import / resolve / rebuild   # 对象同步层命令（import 只预览，正式导入一律拒绝；rebuild 重算本机 views/冲突）
pws selftest                              # 本地夹具自检（无网络）
```

配置与数据分离：配置 `~/.config/pi-workspace-sync/config.toml`；数据仓 `~/.local/share/pi-workspace-sync/repo`（分支 `sync/v1`）；状态/锁/journal/冲突/本机派生视图 `~/.local/state/pi-workspace-sync`（视图在其 `views/` 子目录）；inbox `~/.cache/pi-workspace-sync/inbox`。
旧配置 `~/.config/pi-relay/config.toml` 与旧数据仓 `~/pi-relay` 仅作只读回退，不删不改。

**旧脚本迁移**：未知长选项和多余位置参数在执行前返回 2。请移除旧 Relay 选项（如 `--role`、`--peer`、`--enable`、`--inject-mustdo`），按 `pws --help` 更新命令。`--no-pull` 没有等价替换；只有确实要同时禁用拉取和推送时才用 `pws sync --no-net`。

`pws init --install --dry-run` 只打印模板，由 systemd 定时执行一次 `pws sync`。旧单元可移除 `ExecStartPre=… pullself`：它按 Git 跟踪分支预拉取，`sync` 自己会按 `[data]` 的 `remote` 和 `branch` 在锁内拉取。两者不一致时先核对分支。`pullself` 命令仍可用，本包不会改写已安装的单元。

周期取 `[schedule].sync_every_min`，入口可用 `--entry` 指定。旧 `[schedule]` 的 `role`、`entry`、`unit_dir`、`save_every_min` 等只在 `doctor` 提示弃用，不参与调度；单元目录仍按 `--unit-dir`、`PWS_UNIT_DIR`、`PI_RELAY_UNIT_DIR` 的顺序解析。

## 数据仓权威内容与本机派生视图

- **数据仓（跨设备 git 合并面）只保存权威输入与水位**：`objects/<kind>/<deviceId>/<fileKey>.json` 是各设备不可变的输入对象，`sync/manifest-<deviceId>.json`、`sync/epoch-<deviceId>.json` 是水位；提交/发布只 `git add` 自身设备 `objects/` 与 `sync/`，不改他人对象、不强制 push。
- **保护已有暂存**：首次和后续提交都只包含本机的已知 kind 对象和上述两个水位；空对象清理也只在本设备目录内进行。其他路径的暂存与工作树版本分别保留。若本机范围内已有暂存，或有暂存且远端更新需要合并，命令会明确中止，不自动 stash；请先处理暂存再重试。
- **派生视图与冲突元数据只在本机状态目录**：`status`/`rebuild`/`readView` 读取的本机视图位于 `$stateDir/views/<kind>/<fileKey>.json`（默认 `~/.local/state/pi-workspace-sync/views`），冲突在 `$stateDir/conflicts/`；它们由全部设备的权威对象确定性重放生成，可随时 `pws rebuild` 丢弃重建。视图/冲突不属于数据仓 git 跟踪面，因此不同设备各自重算不会制造跨设备 merge 冲突。
- **旧仓兼容与迁移**：旧数据仓历史里已有的被跟踪 `views/` 不再被读取、写入或提交，新版本也不会删除远端历史或改写旧提交；它们仅作为非权威旧缓存留在原处。视图迁移可跑一次 `pws rebuild` 把视图材质化到本机 `$stateDir/views`；重新发布前还需核对下节的设备基线。若旧 `views/` 仍在工作树中且被跟踪，可自行决定是否清理，但不要把它当作权威数据。
- **只读边界**：本机重建的视图只是派生展示，不是写回任务板 DB、mailbox、auto/next 等宿主状态的路径；即使 `writeback.allow` 非空，v1 本机同步清单仍声明 `capabilities.writeback: false`。`pws import --dry-run` 仅列目标（退出 0），正式导入返回 `read-only-mirror`（退出 1），均不写宿主。`status`、`rebuild`、`resolve` 和同步采集也只读宿主运行态。

## 同设备恢复

**同一 `device.id` 只保留一个连续写者。** 恢复旧盘、克隆、换源、换目标、升级旧仓前，先暂停该身份的自动同步并封存现场。数据仓拉到新版本不代表宿主也更新了。不要用 `--no-net`、`--push-only`、删状态、改设备名或反复同步强行过关。

- 新设备从空命名空间开始，计划联网发布的请在第一次采集前配好远端（以后新增远端也算换目标）。正常采集后在 `$stateDir/device-base-<deviceId>.json` 分开记本机输入与已确认发布版本的摘要。它不是缓存，不进 Git。连续修改、完整删除、显式离线提交、他机独立进展仍可同步。只拉取（含 `status --pull`、`pullself`）、预演、重建和只读追赶都不滚动基线。
- 本设备权威对象、删除、清单、epoch、目标或源路径与记录不符，旧仓有输入却没有可用记录，或设备路径有来历不明的未提交修改时，整批停写。`sync --json` 通常返回 3、`abort_reason:"device-baseline"`、`retryable:false`；检查 `baseline.reason`。若快进失败且发现同身份分叉，仍报 `pull-failed`；**有 `baseline` 就转人工**，即便拉取标了可重试。`local-changed`、`remote-changed` 或 `missing-or-invalid` 表示本地输入、上游输入或本机记录需核对。已完成的快进会保留；推前才发现变化时可能已有本地提交或前一次推送尝试，检查 `commit` 和 `push.attempts`。无差异追赶可返回 0（`READ-ONLY`），只重建本机视图，不提交、不推送，也不授权下一轮写入。

### 人工核对和解除（含没有基线的旧版本）

1. 保留旧源、旧基线、仓和状态；核实唯一写者、配置路径、唯一且相同的拉取/推送地址和分支。查工作树、索引、两端提交和未确认推送。先隔离并核对所有独有进度，不能证明可舍弃就继续停写。`dirty-inputs` 要核查设备路径中的未提交文件；`wrong-branch`、`target-changed` 或 `unverifiable` 先核查仓、分支、远端与源配置。有分叉时保留原仓，另用核实过的远端干净副本比对，**不**直接重放或强推。
2. 对照可信生产者记录、Git 历史和当前权威输入，逐 kind/key 核实修订、值、缺席、删除和 baseHash、两份水位。用宿主支持的流程先对齐到认可版本；本工具不写回。确认每个相关源都完整且期间不再变动。若不能独立证明源与正式版本的对应关系，继续封存。确需回改或重建删除项，在确认基线之后另作明确的新操作。
3. 先用 `pws sync --dry-run --json` 检查本地计划（不联网）。仅在上述核对完成且现场保持不变时，运行完整的 `pws sync --json` 复核，**该命令不是预演**。有远端时确认真正拉到预期分支且 HEAD 与远端一致。检查所有相关 kind 均 complete、无错、零写删、未提交、未推送。只在 `baseline.review` 存在且人工确认无误时，保留原件后将**该 JSON 子对象本身**原样写入状态目录内权限 0600 的新临时文件，再同目录原子改名为 `device-base-<deviceId>.json`。它是人工确认记录，**不要自动复制、跨机器套用或自行拼字段**。无候选、目标变化、来源不全或结果不明时不解除。再做预演、单次正常同步并核对远端逐键结果和水位，最后才恢复调度。

保护依赖正常 Git 工作仓、可信的独立本机状态、固定源和单写者。离线只能看到本地与已知跟踪版本。若只回滚同一路径的宿主数据，或克隆了匹配的最新仓和基线却配了旧源，程序无法区分它与用户有意回改。人工核对不能省略。详见[保护范围和竞态](docs/pi-workspace-sync-design.md#同身份恢复保护)。

## 拉取失败中止

- `pws sync` 真正尝试拉取远端且失败（冲突、不可达、认证失败等）时，会在采集/写对象/重建视图/提交/推送**之前**中止，保留本地 HEAD、对象、manifest 水位、视图与冲突原状，并返回可重试的降级结果（`rc=3`，JSON 含 `degraded:true`、`aborted:true`、`abort_reason:"pull-failed"`、`retryable:true`，`push.skipped:true`）。
- 显式本地模式 `--no-net`（以及 `--dry-run`/无远端/无 git 仓）不算拉取失败；通过基线检查时仍可本地增量和提交（预演只读），不尝试远端；`--pull-only` 仍只拉取，不写对象、manifest 或本机视图。推送重试里的 rebase-pull 失败同样不会继续推送。

对象键最长 200 个 UTF-16 码元，且经过 `encodeURIComponent` 编码、加上 `.json` 后的文件名不能超过 255 字节。无法落盘的键计入 `invalid`，不影响同批其他对象。

`pws resolve --pick local` 或 `--pick remote` 只裁决当前版本和冲突集合。设备提交新版本或租约到期后，重建会重新判断冲突；不能选取已过期的租约。

同一数据仓的所有写者须共用一个状态目录（`stateDir`），本机视图也按该 `stateDir` 隔离。`sync`、`rebuild`、`resolve` 及数据仓拉取和发布共用其中的 `sync.lock`，保护同一 `stateDir` 下的数据仓写入和本机视图/冲突重建；**不同状态目录之间不互斥**，升级时不要并行运行旧版，也不要把该锁当作跨设备/跨状态目录的分布式锁。锁忙时 `resolve` 跳过且返回 0，不能仅凭退出码确认裁决已落盘；用 `resolve --list` 复核后重试。`status --pull` 此时只展示本地副本，JSON 标记 `pull.skipped` 和 `reason: "busy"`。

## 完整快照、删除语义与源契约

`sync` 的退出码表示同步流程结果，不保证每个源都采集成功。文本模式会提示 `partial`、`error` 和 `unsupported` 的来源；自动化请同时检查 `--json` 的 `adapter_status` 和 `errors`。

- 每个 adapter 的 `collect()` 结果带 `kindStatus`/`completeKinds`/`errors`，区分 `complete`（有效且完整）、`partial`（截断、受限或有坏记录）、`missing`（源路径不存在）、`error`（权限/损坏/读取失败）与 `unsupported`（未知源 schema）。`toObjects()` 仍返回对象数组以兼容旧调用。
- 只有 `complete` 的 kind 才与本设备已提交的观测集合比较：本轮完整集合中消失的 key 会生成 `tombstone: true`、`rev.deleted: true`、`rev.baseHash` 指向旧版本的删除/失效对象并写入本设备命名空间；第二次无变化同步写入 0、不推进 manifest 水位。非完整的 kind 不推断删除，也不阻塞其它完整来源。
- `partial` 仍按正常增量规则写入本轮采到的合法对象，包括同键更新；未采到或跳过的旧键保持原样。例如 `handoffs.json` 的 `links` 中 A 有更新、B 为 `null`、C 不见了，则更新 A，报告坏项并保留 B、C。字典用非空键，数组项须有 `id` 或 `linkId`，不用下标造键；完整的 `{}` 或 `[]` 才表示链接集合为空。
- 合并层按既有策略消费 tombstone：LWW/or-set/append-only 取更新修订的 tombstone（view 标 `deleted: true`、`value: null`）；device-scoped 移除该设备旧条目；CAS 把 tombstone 作为终态删除修订参与冲突记录；租约 OR-Set+TTL 跳过失效声明，全为 tombstone 时清空 `declarations`/`owner`。空有效源集合（例如 next 目录存在但无标记）会删除旧视图对象；源目录/DB 根本不存在则保持旧对象不猜测删除。
- taskboard 采集只用 Node 内置的 [node:sqlite](https://nodejs.org/api/sqlite.html)，在同一个只读事务中读取版本、表结构、任务、租约与依赖。禁用该模块或打开失败时报告 `error`，保留旧对象，不再用外部 `sqlite3` 重读。其他适配器可继续采集。
- taskboard adapter 校验源 SQLite `PRAGMA user_version` 并声明支持范围（见 protocol 的 `TASKBOARD_SOURCE_SCHEMA`，当前 0–11；v10 的回调发件箱不采集，v11 的 `tasks.model` 按任务字段采集，0 表示未写版本的旧库），同时核对已知列。即使是空表也必须有键列 `tasks.id`、`leases.task_id`、`task_deps.task_id` 和 `task_deps.depends_on`，不要求旧库具备所有可选列。未知版本返回 `unsupported`；缺表、缺键列或出现未知列时对应表报错，同库其它表按 `partial` 处理，三个 kind 都不推断删除。租约按 `expires_at` 与构建时的 `now` 展示 `active`/`validity`（过期或缺失到期时间均不活跃）；同步层不回收、不写回任务板 DB。
- `sync --dry-run` 只报告拟写入/拟删除数量，不落 tombstone、不改 manifest 水位、不改 views；`sync --json` 输出包含 `errors`、`adapter_status`、`deleted`/`deleted_keys`（以及 `views_dir` 指向本机视图目录）。新增 `rev.deleted` 为可选兼容字段，v1 对象信封与旧对象读取不变。

## 验证

```bash
node --test test/*.test.mjs
node bin/pws.mjs selftest
node scripts/check-hardcode.mjs
```

本仓不保留 `package-lock.json`；唯一 npm 依赖是同生态零依赖库 `pi-session-jsonl`（`>=0.1.0`），
本地验证可把 sibling checkout 软链到 `node_modules/pi-session-jsonl`（`node_modules/` 已在 `.gitignore`）。

[设计取舍与边界](docs/pi-workspace-sync-design.md)
