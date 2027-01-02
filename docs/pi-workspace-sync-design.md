# pi-workspace-sync 改名与范围收敛设计（v2）

> 后续 v3 调整：四个子仓/四个 npm 包已合并为本仓单包 `pi-workspace-sync`（保留 `src/protocol`、`src/adapters`、`src/core` 目录分层与 `pws` CLI），下文 §2/§6/§7 中关于四仓/四包的描述为历史记录。
> 实施边界：本设计只改**文件内容与包名/命令/路径常量**；**目录名与远程仓名重命名由用户最后执行**（避免 pi 会话索引按 cwd 断裂）。

## 0. 一句话

**pi-workspace-sync 是 pi 的「工作状态同步」工具：把 `~/.pi/agent` 及周边运行态中 git 装不下的进度抽成类型对象，按设备命名空间做离线增量同步，并在另一台设备上重建可用视图。它不是实时转发/接力工具——实时控制面归 pi-hub。**

## 1. 为什么改名（证据）

- 生态：无官方立项；社区个人项目偏向**离线同步**（pi-session-sync 同步 sessions+missions、Syncthing、git 任务板、Celesto push）；实时转发已有 Pi-Remote / issue #11715（`no-action`），且 pi-hub 占据 live handoff。
- 本地：elden 三通道实测常不可达；`pi-relay` 从未上线（数据仓 `sync/v1` 零提交、无 systemd 单元、无全局 CLI）；真实用过的需求是「平板夜间独立跑 → 上电合流重建」，痛点是设备命名分裂与断电后人工重建现场。
- 旧 relay 命令（`save/harvest/take/close/inbox`）从未被真实使用，且职责已被 pi-hub / git / tablet-sync 覆盖 → v2 移除，不再背「接力」包袱。

## 2. 名称与包

| 项 | v1（旧） | v2（新） |
|---|---|---|
| 产品名 | pi-relay | **pi-workspace-sync** |
| npm 包 | `pi-relay-{protocol,adapters,core,cli}` | **`pi-workspace-sync-{protocol,adapters,core,cli}`**（`pi-workspace-sync` 已被占用？已 `npm view pi-workspace-sync` = 404，单包名亦空闲） |
| CLI bin | `pi-relay` | **`pws`**（主）+ `pi-workspace-sync`（长别名），均指向 `bin/pws.mjs` |
| 配置目录 | `~/.config/pi-relay/` | `~/.config/pi-workspace-sync/` |
| 数据仓 | `~/.local/share/pi-relay/repo` | `~/.local/share/pi-workspace-sync/repo`（分支仍 `sync/v1`） |
| 运行态 | `~/.local/state/pi-relay/` | `~/.local/state/pi-workspace-sync/` |
| 缓存 | `~/.cache/pi-relay/` | `~/.cache/pi-workspace-sync/` |
| 环境变量 | `PI_RELAY_*` / `PI_SYNC_*` | **`PWS_*`**（`PWS_CONFIG_DIR` / `PWS_DATA_DIR` / `PWS_STATE_DIR` / `PWS_INBOX_DIR` / `PWS_DEVICE_ID` / `PWS_BRANCH` 等；旧 `PI_RELAY_*`/`PI_SYNC_*` 仅作只读兼容映射） |
| 对象 schema | `pi-sync/v1` | **`pi-workspace-sync/v1`** |
| systemd 单元 | `pi-relay-*.timer` | `pws-*.timer`（`init --install` 生成，v1 的 `install` 命令不再单独存在，合入 `init`；仅打印/dry-run） |

包间依赖仍声明 `latest`；版本统一升 **0.3.0**（破坏性改名）。

## 3. 命令面（v2）

| 命令 | 作用 | 副作用 |
|---|---|---|
| `pws init` | 生成配置（含稳定 `device.id` UUID + aliases）、数据仓目录、epoch；`--install --dry-run` 打印 systemd 单元 | 写配置/state；不联网 |
| `pws doctor` | 有效配置、来源、路径体检、设备身份归一、legacy 回退项 | 只读 |
| `pws status` | 本机同步水位 + 数据仓各设备 manifest/object 计数 + 本机 state views/待裁决冲突（**纯本地，不做 ssh 探测**） | 只读（`--pull` 可选拉仓） |
| `pws sync` | 跑启用的 adapter → 对象信封（`objects/<kind>/<deviceId>/`）→ 本机 state `views/` 重建 → git publish（`--no-net`/`--pull-only`/`--push-only`/`--kind`/`--adapter`） | 写数据仓权威对象/水位与 state；可联网 |
| `pws export` | 导出对象信封到 stdout/目录（不写仓、不联网） | 只读 |
| `pws import` | 显式写回本机；v1 `writableKinds=[]` 一律拒绝并退出 1（`--dry-run` 只列将写项） | 默认无写 |
| `pws resolve` | 列出/裁决冲突（`--list` / `--pick <local|remote|hash>`） | 写 state views/conflicts |
| `pws rebuild` | 从 `objects/` 重新计算全部本机 `stateDir/views` 与冲突清单（可丢弃重建；`--kind` 限定） | 写 state views/conflicts |
| `pws selftest` | 本地夹具自检（无网络） | 无 |
| `pws pullself` | 仅拉取共享数据仓（保留，供定时器） | 写数据仓/state；联网 |

**移除**：`save`、`harvest`、`take`、`close`、`inbox`、`install`。对应模块与测试一并删除；`lanes.mjs`/`hub.mjs`/`shared-data.mjs` 删除（`registry.mjs`/`gitops.mjs` 仅保留 `sync`/`publish` 需要的部分；无引用即删）。协议里 `COMMANDS` 表同步为上述命令。

## 4. 配置契约（v2）

`~/.config/pi-workspace-sync/config.toml` 顶层保留并简化：
- `device = { id = "<uuid>", aliases = ["pc","xuqianhui"]（示例，实际由 init/用户填）, hub_device_id = "" }`
- `sync = { repo_dir, objects_max_kb=256, max_blob_mb=0, text_clip=4000, push_retries=3, stale_presence_min=15, adapters_enabled=[7 个] }`
- `writeback = { allow = [] }`
- `pi = { sessions_dir, auto_next_dir, agent_dir, taskboard_db, session_history_dir, mailbox_dir, pi_hub_dir, handoff_state_dir, session_locks_dir, session_integrity_dir, mustdo_dir }`
- `legacy = { repo_dir = "~/pi-relay", read_fallback = true }`（只读回退旧 `status/next` 展示，不写）
- `schedule = { save_every_min, harvest_at… }` 精简为 `sync_every_min`；`ssh/lanes/registry/hub/take/save/harvest/host/peer/hosts` 等旧键解析时**容忍但不使用**，`doctor` 标 `deprecated`。
- adapter 7 个不变：`auto-next`、`auto-session`、`session-index`、`session-history`、`handoff-pointer`、`mailbox-presence`、`taskboard`。

## 5. 迁移与兼容

- 读旧配置：若新配置目录不存在但旧 `~/.config/pi-relay/config.toml` 存在，`loadConfig` 只读解析并在 `doctor` 提示「迁移到新路径」（不自动搬文件）。
- 旧 `PI_RELAY_*`/`PI_SYNC_*` 环境变量保留映射（`LEGACY_ENV_MAP`），新 `PWS_*` 优先。
- 旧数据仓（`~/pi-relay` / `~/.local/share/pi-relay/repo`）只读回退，不删不改。
- 对象 schema 字符串变更：旧 `pi-sync/v1` 对象在 `validateObject` 中拒收（从未上线，无迁移负担）；`readAllObjects` 对旧 schema 跳过并计入 `doctor` 警告。
- **零硬编码门禁**：`scripts/check-hardcode.mjs` 目标目录改为按各包 `package.json` 的 `name` 前缀 `pi-workspace-sync-` 自动发现（不再写死目录名），保证目录重命名前后都能跑。

## 6. 实施切片（给子代理）

1. **协议 + 适配层**：`pi-workspace-sync-protocol`、`-adapters` 包名/导入/描述/README；schema 常量、`COMMANDS`、`DEFAULTS`（去 relay 字段，加 `PWS_*` 映射）；7 个 adapter 的包引用与路径默认值。
2. **core**：包名/导入/描述；默认路径改新 XDG 名；删除 relay 命令模块与 `lanes/hub/shared-data` 及无引用模块；重写 `status`（离线）、`init`（含 `--install --dry-run` 单元模板、device UUID、epoch）、新增 `rebuild` 命令；`sync/engine` 与 `publish` 去 relay 依赖；`selftest` 改命令面与路径；测试更新（删除 relay 专属用例，新增/保留 sync/adapters/protocol/hardening/rebuild 用例）。
3. **cli + 文档 + 脚本**：`bin/pws.mjs`、`package.json`（bin/名称/版本/仓库 URL 指向新仓名）、`usage()` 文案（定位写「pi 工作状态同步」）；四包 README、容器仓 `README.md`、`MIGRATION.md` 增补 v2 改名片；`scripts/check-hardcode.mjs` 目录自动发现；容器仓 `AGENTS.md` 保留说明。
4. **验证**：`node --test pi-relay-core/test/*.test.mjs`（目录名用户重命名前不变）、`node pi-relay-cli/bin/pws.mjs selftest`、`node scripts/check-hardcode.mjs`、`npm pack --dry-run` 四包。
5. **不动**：四个子仓目录名、容器仓根目录名、`node_modules` 软链、git remote、不安装全局、不联网、不提交（除非用户另说）。

## 7. 用户最后一步（目录/远端重命名清单）

1. 容器仓 `pi-relay/` → `pi-workspace-sync/`；四个子仓目录 `pi-relay-{protocol,adapters,core,cli}` → `pi-workspace-sync-*`。
2. 重建 `node_modules` 软链（`../../pi-workspace-sync-*`）。
3. 四个 GitHub 仓改名（`xiaquwan1001/pi-workspace-sync-*`）并对齐 package.json 的 repository URL；npm 发布 `pi-workspace-sync-{protocol,adapters,core,cli}@0.3.0`（顺序 protocol→adapters→core→cli）。
4. 旧 `~/.config/pi-relay/` 配置迁移到 `~/.config/pi-workspace-sync/`（可选，`doctor` 会给提示）；旧数据仓可留作只读回退。


## 完整快照、删除语义与源契约（ARCH-06）

- **采集三态 + schema 契约**：各 adapter 新增 `collect(ctx)` 返回 `{ objects, kindStatus, completeKinds, status, errors }`；状态为 `complete` / `partial` / `missing` / `error` / `unsupported`。只有 `complete` kind 允许推断删除；`partial`（截断、超限、权限、坏文件、部分缺失）、`missing`（源目录或 DB 不存在）、`error`、`unsupported`（taskboard `user_version` 不在声明范围或出现未知列）均不发删除、保持旧对象并上报可见错误。`toObjects()` 保留返回数组的旧接口。
- **删除修订**：引擎以本设备在数据仓中已提交的非 tombstone 对象为基线，与当前完整集合比较；消失的 key 生成 `tombstone: true` 的 v1 对象，`rev` 带 `deleted: true`、`baseHash`（旧版本 hash）与严格递增的 `at`，同 key 覆盖本设备旧版本。二次无变化同步不产生新对象/删除对象。`dry-run` 只计算计划，不写 tombstone/views/manifest。
- **合并行为**：LWW/or-set/append-only 由 tombstone 按修订时间胜出并输出 `deleted: true`、`value: null`；device-scoped 过滤已删除设备的条目，全部删除时 winner 为 null；CAS 把 tombstone 视为终态删除修订并保留冲突元数据；lease 的 OR-Set+TTL 只聚合未删除条目，`active` 需要 `expires_at` 存在且晚于构建 `now`（缺失到期时间不再永远活跃），全为 tombstone 时 `declarations: []`、`owner: null`。另一设备仅 `rebuild` 也读取 tombstone，不会复活旧值。
- **源所有权**：taskboard 只校验并读取 `PRAGMA user_version` 与已知列（当前支持 0–11；v11 的 `tasks.model` 按任务字段采集，v10 回调发件箱不采集），不迁移、不回收、不改写 DB；租约有效性只按源 `expires_at` 展示，不在同步层复制任务板 reap 策略。协议新增可选 `rev.deleted` 与 `TASKBOARD_SOURCE_SCHEMA` 常量，旧 v1 对象缺省按非 tombstone 兼容读取。


## 派生视图隔离与拉取失败中止（ARCH-07）

- **数据仓权威内容**：跨设备 git 合并面只保留 `objects/<kind>/<deviceId>/`（不可变输入对象）与 `sync/manifest-*`、`sync/epoch-*`（水位）。`sync`/发布只提交自身设备的对象目录与 `sync/`，不改他人对象、不强制 push。
- **派生视图本机化**：`views/<kind>/<fileKey>.json` 与 `conflicts/` 只是从全部设备权威对象确定性重放的派生输出，默认写到各机状态目录 `$stateDir/views`、`$stateDir/conflicts`，不进入数据仓 git 提交与合并面；`status`/`rebuild`/`readView`/`resolve` 均按 `stateDir` 读写。低层 API 未提供 `stateDir` 时回退的 `repoRoot/views` 仅是非权威本机缓存，绝不能提交或参与合并。
- **旧仓兼容**：旧数据仓历史中已跟踪的 `views/` 被兼容忽略（不读、不写、不提交、不删除），远端历史与旧提交保留；升级后用 `pws rebuild` 将视图材质化到新 `$stateDir/views`；发布另受同身份恢复保护。视图只是派生展示，不是写回任务板/mailbox 的通道；写回仍只经 `pws import`（v1 只读镜像默认拒绝）。
- **拉取失败中止**：真正尝试拉取且失败（rebase 冲突、远端不可达、认证失败等）时，`syncEngine` 在采集、写对象、重建视图、更新 manifest/epoch、本地提交和推送之前返回可重试降级结果（`rc=3`、`degraded:true`、`aborted:true`、`abort_reason:"pull-failed"`、`retryable:true`、`push.skipped:true`），本地 HEAD/对象/水位/视图/冲突保持原状。`--no-net`/`--dry-run`/无远端不算拉取失败；`--pull-only` 仍只拉取（失败同样中止且不写对象）。`pushWithRetries` 的 rebase-pull 失败立即返回失败，不继续 push。
- **锁边界**：同一 `stateDir` 的 `sync.lock` 继续覆盖 `sync`/`pull`/`resolve`/`rebuild`/`publish`；不同 `stateDir` 之间不互斥，该限制不因本任务改变，也不夸大为跨设备锁。

## 同身份恢复保护

**不把“取回”当作“采集过”。** 设备命名空间不是多写者合并单元。只读采集与推送之间，在同一把锁下用 [device-base](../src/core/sync/device-base.mjs) 比较三项摘要，保存在本机 `device-base-<deviceId>.json`（version 1，含 deviceId），不改变数据仓协议。

| 字段 | 核对内容 | 何时推进 |
|---|---|---|
| target | 仓路径与模式、源配置/路径、remote、分支、单一且相同的 fetch/push 地址；不存明文地址 | 首次采集或人工确认 |
| local | 本机 HEAD 中已知 kind 的本设备 JSON 路径、模式和完整 blob id（包括 rev、删除、baseHash），加 manifest 与 epoch；非 Git 仓按文件内容核对 | 通过检查、采集后本地提交成功（非 Git 为写完本地文件）；失败不推进 |
| remote | 同一范围的已确认发布版本；未发布初值为空集合 | push 返回成功后；离线或拒推不冒充已发布 |

- 仅无本机记录、无本设备输入和清单且未发现其历史时可按新设备开始（允许 init 的 epoch）。已有输入缺证、摘要不符、未确认的设备工作树变更均停写；非本机暂存不自动清理。正常采集仍可清理未跟踪的本机空对象。低层 `publishData` 可提交首次已备好的新设备文件，但不代替采集建基线。已有记录时只推已核对的提交，不代收手工修改。
- 普通同步先按 ARCH-07 拉取，成功后只读采集，在推断删除、清理和写入前检查。只拉取、预演、重建不确认输入；显式离线和只推也查本机记录及已有跟踪分支。各轮推前复核 HEAD 和实际 FETCH_HEAD，不能只比重放后的结果。快进失败时重新 fetch，在 rebase **之前**检查，拒绝未经确认的本设备变化，即使两边改不同键且清单相同。其他设备独立推进仍可重放。原拉取失败不采集、不写本机状态；快进失败又命中保护时保留原失败出口，另有 `baseline` 诊断，须人工处理。
- 同值追赶只做本机展示：完整源中每个活动键、命名空间、值摘要都要一致，已删除的键不能活动，覆盖所有已有 kind。采集可能重新生成 rev.at；值相同不证明修订相同，**绝不**据此推进记录。旧数组接口仅允许非空一一匹配且无删除的只读追赶，不提供候选。无远端或刚核实 HEAD 与远端相同、对象可读且源完整对齐时才考虑给出人工核对候选。旧仓升级和恢复遵守[人工核对和解除](../README.md#同设备恢复)；拿不到独立依据就不迁入。
- **边界**：只针对同一身份、普通完整工作仓、规范 v1 路径和受信配置，非恶意输入验证或来源认证。看不到未拉到的进展；不证明历史从未分叉或状态未被整体复制/回滚。源内容回退但本地仓、远端与确认记录都相符时，无法识别操作者意图。不同状态目录、外部 Git/旧版/低层写接口、手改基线、替换源或修改配置不受锁约束。取回、采集、提交、推送和单文件原子改名不是一个事务；中途失败可能已有部分写入、提交、推送或未记录的确认。推前重查不能锁住远端；拒推、丢回执及再次竞争后先对账，不承诺自动恢复或恰好一次。
