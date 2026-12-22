# pi-relay 重构实施计划（对象同步层 v1 设计草案）

> 状态：可直接实施的设计草案（只读审计 + 写本文；未改代码、未部署、未联网、未动 systemd / 旧仓 `~/pi-relay` / 旧 timer）。
> 基线：`docs/pi-sync-design.md`（307 行，对象模型 + pi 存储面审计）；实测数据为 2026-12-22（PC，hostname `xuqianhui`），全部为 `du -sh` / schema 抽样，未读凭据正文、未批量读会话。
> 读者：实施 lane 的 4 个 agent、reviewer、以及后续维护者。

本文对基线 §12 的 D1–D7 **全部拍板**（§2 决策表），并把首版 scope、adapter schema、CLI 契约、并行切分与门禁写到可直接开工的粒度。

---

## 0. 一句话

**pi-relay 从「PC⇄平板的接力脚本」升级为 npm 包形态的 pi 工作流进度同步工具：保留 `save/harvest/take/close/inbox` 作为代码/摘要传输层，在其上新增一个「对象同步层」——把 `~/.pi/agent` 与周边存面中 git 装不下的运行态/索引/DB/邮箱/交接指针，抽象成带设备命名空间、可合并、可幂等增量、可断点续传的对象（`objects/` + `views/` + `sync/`），以「默认只读镜像 + 显式 import」写回。**

---

## 1. 定位与边界（A）

### 1.1 git 不覆盖什么（实测，直接证据）

`~/.pi/agent` 是 git 仓 `pi-agent-config`（`origin=github.com/xiaquwan1001/pi-agent-config`、`ustc=git.ustc.edu.cn:xqh/pi-agent-config`），**白名单式 `.gitignore`**（实测条目：`!AGENTS.md !settings.json !mcp.json !models.json !memory !skills !extensions !patches !bin !scripts !tablet-sync !agents`，并显式排除 `/state/session-index/`、`/models-store.json`、`/trust.json`、`/_archive/`、`/memory.bak*`、`memory/.docs-health.json`）。260 个跟踪文件只覆盖**配置/记忆/技能/扩展/规则**。

实测**不进 git** 的 pi 存面（2026-12-22，PC）：

| 路径 | 体量 | 实测结构/数字 | 为什么不进 git |
|---|---|---|---|
| `~/.pi/agent/sessions/` | **4.7 GB** | 184 个 `--cwd--` 目录；最大 `lobcorp-remake-rs` 1.2G、`pi-plugins` 662M、`pi-hub` 626M、`netease-mini-player` 524M、`Pili++` 422M；`subagent-artifacts` 单目录最大 352M（pi-hub）/180M/111M | 大件 + 隐私 jsonl；session-index.md 明确「只索引不存原文」 |
| `~/.pi/agent/state/` | 18 MB | `auto/` 6.7M（`next/` 1 个 json、`session-*.json` 11 个、`waiting/`、`heartbeat/`、`bg/`、`takeover/`、`boot-done/`、`boot-consumed/`、`audit.log` 942K + 两份 2.0M 轮转）、`taskboard/` 5.2M（`board.db` **3.32MB SQLite**、`POINTER.md` 7.0K、`boot-state.json`、`briefs/`）、`agent-handoff/` 2.1M、`session-index/` 36K、`handoffs/` 12K、`session-spawn` 1.6M | 高频运行态（秒级 pid/heartbeat）、SQLite、日志 |
| `~/.pi/agent/mailbox/` | 8.1 MB | `inbox/<pid>/`、`pending/<uuid>/`、`presence/*.json` **20 个**、`state/delivered-ids.json`、`logs/` | 邮箱/投递状态与运行态 token |
| `~/.pi/agent/session-history/` | 1.7 MB | **2 个**哈希目录：`meta.json`（键 `v,sessionFile,dev,ino,size,updatedAt`）+ `shadow.jsonl` | 本机 inode 绑定、影子日志 |
| `~/.pi/agent/session-integrity/` | 2.7 MB | `owners/` **65 个** `*.owner.json`（键 `v,token,pid,instance,startTime,sessionFile,cwd,mode,claimedAt,updatedAt`）、`claims/`、`conflicts/`、`runtime/` | 会话归属锁 + 本机 pid/token |
| `~/.pi/agent/session-locks/` | 12 KB | **1 个** `*.lock/owner.json`（键 `v,pid,host,bootId,startTicks,instanceId,source,idleYield,sessionFile,acquiredAt,ownerPid`） | 设备租约只能单机生效 |
| `~/.pi/agent/missions/` | 25 MB | `index/` **2275** 个 `<sha256>.json` + `projects/` | 未被 config 仓白名单纳入 |
| `~/.pi/agent/agent-handoff.json` | 54 B | `{minBriefChars:40, kickoffMode:"pointer"}`；`state/agent-handoff/last-handoff.json`：`at,fromPid,fromSessionId,cwd` | 交接指针，不入库 |
| `~/.config/pi-hub/` | — | `devices.json`（版本 1，**20 设备**，键 `id,name,platform,publicKeyPem,tokenSha256,fingerprint,createdAt,lastSeenAt,revoked,revokedAt`）、`handoffs.json`（version 1，`links` **169 条** 字典，值 `{parentId,parentRelation,relation,at}`）、`boot-sessions.json`、`sessions-inactive.json`、`token`/`ops-auth.json`/`hub.env`（凭据） | 凭据与 hub 运行时状态 |
| `~/.pi-web/` | 20 KB+ | `pi-package-dismissals.json`、`session-pins.json`、`session-unread.json`、`sessiond-owner.json`、`sessiond.sock`、`plugin-data/` | 设备本地 UI 状态/socket |
| `~/.pi/plans/`、`~/.pi/reports/` | 3.5 MB / 7.6 MB | 跨项目 plan/报告（文本）；含一次性 `cleanup-*` 目录 | 不在 config 仓白名单 |

归纳（直接证据）：① 高频运行态；② SQLite/DB/WAL/sock/fifo 无法行级合并；③ 4.7G 会话与 `subagent-artifacts`（352M/180M/111M）；④ 凭据（`auth.json`、`trust.json`、wechat `credentials*`、pi-hub `token/ops-auth/hub.env/admin.json`、`models-store.json`）；⑤ 设备本地身份/租约（`pid/procStart/bootId/startTicks/token/dev/ino`）；⑥ 旧 relay 只做「注册 git 仓的 WIP 快照 + status/next/sessions 摘要」，且 `~/pi-relay` 实测仅 **27 个跟踪文件**、`status/{elden,pc,xuqianhui}.json` 三份并存（`pc.json` 与 `xuqianhui.json` 均 23 仓，命名分裂）。

### 1.2 单个 git 远端不够什么（为什么不能只靠 git）

1. **语义装不下**：git 树只记录「文件版本」，没有 kind / 设备作用域 / 主键 / 合并策略（LWW、CAS、OR-Set、只读镜像）的元数据；租约/邮箱/锁跨机不能「搬运」，只能「声明可见」。
2. **并发模型装不下**：一个分支一条线性历史，N 设备写同一棵树只能 `rebase` 互相踩；`wip/<host>` 分支每仓一个已经很多，再给每个 pi 存面开分支不可维护。对象模型是「每设备写自己的 `objects/<kind>/<deviceId>/`，`views/` 派生可重建」→ 天然无写冲突。
3. **增量/断点/去重装不下**：git 没有 `key+hash` 幂等去重、没有 `manifest` 游标、没有「0 字节 object」以外的对象级校验；0 字节 loose object 事故已发生过（旧 README 记录 2026-12-16）。
4. **脱敏/过滤装不下**：git 不懂「默认拒绝凭据」「剥离 pid/procStart/token」「大件截断摘要」。
5. **dual push 装不下**：现有 `save.push_github`（旧仓已有双远端）只是把同一棵树再推一遍；`~/.pi/agent` 的 config 仓双 remote（github+ustc）同理——**更多远端 ≠ 对象语义**：状态目录、DB、邮箱、指针依旧无处可去，且没有跨设备命名空间、冲突双留与只读/可写边界。

### 1.3 为什么需要「对象同步层」

只有对象模型能同时做到：把每个 pi 存面声明成 adapter（读→对象）；用 `kind` 决定合并策略（device-scoped / LWW / 行级 CAS / OR-Set / 只增 / 派生）；用 `deviceId` 命名空间让 N 设备并发无写冲突；用 `hash+manifest` 做到幂等增量与断点续传；用 allowlist+denylist+redact 把凭据与大件挡在出口；用「只读镜像 + 显式 import」避免对端写坏本机运行态。

### 1.4 与现有系统的分工（拍板）

| 系统 | 角色 | 边界 |
|---|---|---|
| git（`pi-agent-config` 等） | 权威中转：代码/配置/已入库记忆/技能 | pi-relay 不覆盖 `git check-ignore` 判定为已跟踪/已入库的文件；不解 `git` 冲突 |
| **pi-relay 旧传输层**（`save/harvest/take/close/inbox` + `wip/<host>` + `status/next/sessions/notes` + `lanes.tsv` ssh 通道） | 继续保留，作为「代码进度 + 人类接力条 + 会话原文 rsync」的传输/调度底座 | 对象层**不替代** `wip/<host>` 快照、不接管 ssh lane、不改旧命名空间；`save/close/inbox` 的产物格式不动 |
| **pi-relay 新对象同步层**（`sync/export/import/resolve` + `objects/views/sync/`） | 本次新增：运行态/索引/DB/邮箱/交接指针的对象化同步 | 默认只读镜像；只写数据仓自己命名空间；不写 `~/.pi/agent` |
| **pi-hub** | 运行时控制面：`POST /v1.handoff`、live 会话、boot 白名单、设备身份库 | pi-relay **不接管**调度；只读消费 `~/.config/pi-hub/{handoffs.json,devices.json,sessions-inactive.json}` 做投影；不复制私钥/token |
| tablet-sync | 宿主→平板一次性配置落位（含 cred 600） | 用途不同；禁止复用 cred 通道 |
| pi-web / wechat | 设备本地 UI/队列 | device scope，首版不采（见 §3.3） |

---

## 2. 最终架构决策（B：D1–D7 逐条拍板）

| # | 议题 | 拍板（按推荐直接定） | 依据/理由 |
|---|---|---|---|
| **D1** | 数据仓归属 | **新建独立数据仓** `~/.local/share/pi-relay/repo`（XDG data），**独立 orphan 分支 `sync/v1`**，remote 沿用既有 `pi-relay.git` 的 URL（`origin`，不新建远端仓，避免外部权限门）。旧 `~/pi-relay`（main 分支，27 跟踪文件）只读回退、不删不改。`sync` 只写 `objects/ views/ sync/`，绝不写 `status/ next/ sessions/ notes/`（这两个面仍归旧 `save/close/inbox`）。 | 避免「一个仓既代码又数据又对象」；orphan 分支与旧 `main` 无树交集，旧 `pi-relay-save.timer` 继续推 main 不冲突；不新建远端 → 无外部权限门。 |
| **D2** | 首版必做 adapter | **6 个**：`auto-next`、`auto-session`、`session-index`（jsonl 尾扫）、`session-history`（仅 meta）、`handoff-pointer`、`mailbox-presence`、`taskboard`（只读导出：`task`/`lease`/`dep`）。其余（`session-integrity`、`session-locks`、`mailbox-item`、`ui-state`、`plans/reports/missions`、`wechat-queue`、`memory-untracked`、`auto-runtime`）**暂缓/opt-in**，不在 v1 实现。 | 覆盖了「git 装不下且值得同步」的最小集；数据量对称（state 18M、mailbox 8M、taskboard 5.2M、session-history 1.7M）；会话原文 4.7G 不碰。 |
| **D3** | 写回策略 | **默认只读镜像**：`sync` 永不写 `~/.pi/agent` / `pi-hub` / `pi-web`；写回只走显式 `import`，且 v1 的 `writableKinds` 白名单为 **空集**（对 MVP 所有 kind 一律 `refused: read-only-mirror`，退出码 1；`--dry-run` 只列出将写什么）。里程碑 2 才开 `memory.note/plan.entry/report.entry`。 | 对端写入与本地活进程（DB 租约、session locks、mailbox 投递、auto next）会互踩；首版最安全的边界也最容易验收（T10 阴性用例）。 |
| **D4** | blob 大件通道 | **`sync.max_blob_mb = 0`（默认禁传，首版不实现传输）**；对象 `value` 上限 **256 KB**；超限**截断摘要 + `truncated:true` + 原 `size`**，不产 blob；契约保留 `blobRef` 字段（v1 从不产生）。里程碑 2 才按 `max_blob_mb<=8` opt-in。 | 4.7G 会话与 `subagent-artifacts` 不适合 git；首版零 blob → 差异化风险最小、Lane 3 不需实现分块续传。 |
| **D5** | 包名/拆分/入口 | **沿用现有 monorepo**（root `pi-relay-suite`，workspaces `packages/*`），**保留** `pi-relay-protocol`、`pi-relay-core`、`pi-relay-cli`，**新增** `packages/pi-relay-adapters`（pi 存面适配层）。**唯一 CLI 入口 `pi-relay`**（`pi-relay-cli.bin`），**不新增 `pi-sync` 名字**（避免命名分裂）；版本 `0.2.0`。npm 发布不在本轮（外部 registry 凭据门），交付走 `npm pack` tarball 本地安装。 | 复用现有 protocol 校验 / core 的 `locks.mjs`、`publish.mjs` git 锁纪律、`util.mjs`；一个 bin 一套用户心智。 |
| **D6** | 多设备范围 | **对象模型与数据仓首版即支持 N 设备**（`objects/<kind>/<deviceId>/<key>.json`；设备清单来自 `sync/manifest-*.json`）。**传输/调度首版仍只走 git（不做 ssh fan-out）**：任何设备 push 自己命名空间即可被见；旧 `harvest/take` 保持双机语义（`config.peer`），不改。 | `deviceId` 天然 N 设备；旧的 `requirePeer()` 只在 2 个 host 时自动推导，保持兼容。 |
| **D7** | 设备身份来源 | **新生成稳定 UUID 作 canonical `device.id`**（`init` 生成，写 `~/.config/pi-relay/config.toml`，不入 git）；`aliases = ["pc","xuqianhui"]` 仅用于**只读回溯**旧命名空间；`hub_device_id` 可选对账字段（只读 `~/.config/pi-hub/devices.json` 交叉引用，不复制任何 key/token）。**不复用 pi-hub 的 id**。 | 实测 `devices.json` 20 条多为 Android 客户端/已 `revoked:true` 的条目，是 hub 鉴权身份；且主机（PC）未必在其中。换机/重装时 epoch 递增。 |

### 2.1 数据仓布局（定稿）

```
<data-repo>/                                  # ~/.local/share/pi-relay/repo（git 仓，orphan 分支 sync/v1）
  objects/<kind>/<deviceId>/<fileKey>.json    # 设备镜像：每端只写自己 deviceId 目录
  views/<kind>/<fileKey>.json                 # 合并派生；可重建；冲突时写冲突元数据
  sync/manifest-<deviceId>.json               # 每设备清单：seq 水位 / adapter 版本+cursor / 能力位
  sync/epoch-<deviceId>.json                  # 设备 epoch（重装/重置递增）
  blobs/<aa>/<sha256>                         # 保留；v1 不产生（max_blob_mb=0）
```
- `<fileKey>` = `encodeURIComponent(key)`，单路径分量、可逆；`key` 长度上限 200 字符（超限拒写）。
- **journal/lock/conflicts 不入数据仓**：`~/.local/state/pi-relay/{journal-<deviceId>.jsonl, *.lock, conflicts/}`（修正基线 §4.3 把 journal 放仓内的写法，统一到 state 目录，对齐既有 `locks.mjs` 与验收 T15）。
- 兼容旧数据仓（定稿）：新分支 `sync/v1` 与旧 `main`（`status/ next/ sessions/ notes/`）**互不读写**；`status`/`doctor`/`inbox` 对旧目录做只读回退（`legacy.repo_dir=~/pi-relay`，可用配置关掉）；**永不删除、永不覆写旧命名空间**。`status/{eldon,pc,xuqianhui}.json` 为历史命名分裂，写永远用 `deviceId`。

### 2.2 写回策略（定稿）

- `sync`（对象→仓）只写本机 `objects/<kind>/<deviceId>/` 与 `views/`、`sync/`；**只 `git add -- objects/<kind>/<deviceId> views sync`**（自己的命名空间 + 派生），绝不 `add -A`。
- `import`（对象→本机）显式、按 kind 白名单；default deny；`writableKinds = []`（v1）。
- `resolve` 只动 `views/`（数据仓）与 `state/conflicts/`（state），不倒写 `objects/` 历史版本（双版永留）。

### 2.3 blob 通道（定稿）

- `sync.max_blob_mb = 0`；`sync.objects_max_kb = 256`；`sync.text_clip = 4000`（文本字段单字段硬上限，可调）。
- 超限策略：`value` 总大小超 `objects_max_kb` → 该对象被替换为「摘要对象」`{truncated:true, origSize, fields:[...省略字段名]}` 或拒写并记 `skipped_big`；**不产 blob**。
- `blobs/` 与 `blobRef` 是里程碑 2 预留。

### 2.4 身份、别名、epoch（定稿）

- `device.id`：UUIDv4，`init` 生成一次；存 `~/.config/pi-relay/config.toml`（不入 git；跨机靠 `sync/manifest-*.json` 互见）。
- `aliases`：`["pc","xuqianhui"]` 仅用于读回退与 `doctor` 归一显示（`xuqianhui → alias pc → <deviceId>`）。
- `hub_device_id`：可选；`doctor` 只在本地 `devices.json` 查到匹配名时提示，不自动写。
- `epoch`：`init` 在同一数据仓新设备 → `epoch=1`；同一 `device.id` 重复 `init` 或数据仓重建 → `epoch+1`；`sync/epoch-<deviceId>.json` 用 LWW `(at, deviceId)` 合并。

### 2.5 四分离路径与配置键（定稿）

| 类 | 默认路径（XDG，可被配置/env 覆盖） | 是否入库 | 内容 |
|---|---|---|---|
| 代码 | npm global / `node_modules` + bin `pi-relay` | 否 | `pi-relay-suite` 各包；不混 `~/pi-relay` |
| 配置 | `~/.config/pi-relay/{config.toml, registry.tsv, lanes.tsv}` | 否 | device.id/aliases、remote、adapter 开关、阈值 |
| 数据 | `~/.local/share/pi-relay/repo`（XDG_DATA_HOME） | **是**（git remote，`sync/v1`） | `objects/ views/ sync/ blobs/` |
| 运行态 | `~/.local/state/pi-relay/`（XDG_STATE_HOME） | 否 | `journal-<deviceId>.jsonl`、`*.lock`、`conflicts/`、manifest 缓存 |
| 缓存 | `~/.cache/pi-relay/`（XDG_CACHE_HOME） | 否 | inbox 暂存、sessions 扫描游标、blob 分片（v1 不用） |
| 旧仓（只读） | `~/pi-relay`（旧 main 分支） | 是（旧 remote） | 只读回退 `status/next/sessions/notes` |

**新增/扩展配置键**（`config.toml`，沿用现有极简 TOML 解析器）：

```toml
[device]
id = "<uuid>"                     # init 生成；勿手改
aliases = ["pc", "xuqianhui"]     # 只读回溯旧命名空间
hub_device_id = ""                # 可选对账

[data]
repo_dir = "~/.local/share/pi-relay/repo"
remote = "origin"
branch = "sync/v1"
remotes = []                      # 可选：每设备多写（dual push 到多 remote）
remote_candidates = []            # 可选：同 save.remote_candidates 语义

[sync]
objects_max_kb = 256
max_blob_mb = 0
text_clip = 4000
push_retries = 3                  # 实际键名：push_retries
stale_presence_min = 15
adapters_enabled = ["auto-next","auto-session","session-index","session-history","handoff-pointer","mailbox-presence","taskboard"]

[writeback]
allow = []                        # v1 空；只读镜像

[legacy]
repo_dir = "~/pi-relay"
read_fallback = true
```

`[pi]` 扩展（默认由 `home` 推导，不写死）：`agent_dir=~/.pi/agent`、`taskboard_db=~/.pi/agent/state/taskboard/board.db`、`session_history_dir=~/.pi/agent/session-history`、`mailbox_dir=~/.pi/agent/mailbox`、`pi_hub_dir=~/.config/pi-hub`、`handoff_state_dir=~/.pi/agent/state/agent-handoff`。`state.dir/state.inbox_dir/data.repo_dir/hub.*` 等旧键全部保留有效（`LEGACY_ENV_MAP` 不动）。环境变量新增：`PI_DEVICE_ID`、`PI_SYNC_DATA_DIR`（=现有 `PI_RELAY_DATA_DIR` 兜底）、`PI_SYNC_BRANCH`、`PI_SYNC_LEGACY_DIR`。

---

## 3. 首版必做 scope（C）

### 3.1 对象信封（定稿，`pi-relay-protocol` 导出）

```jsonc
{
  "schema": "pi-relay/v1",
  "kind": "auto.next",                       // 见 §3.2；未知 kind → 拒写/只读归档
  "namespace": {
    "deviceId": "9b2f...uuid",               // 写者设备
    "scope": "shared",                       // device | shared | project
    "project": "pi-plugins"                  // scope=project 时必填，否则 null
  },
  "key": "af9e0ccb-e506-4115-95c2-8e73da7a58a7",  // kind 内唯一、稳定；绝不用 pid
  "rev": { "seq": 0, "at": "2026-12-22T00:55:43.087Z", "baseHash": null, "origin": "deviceId" },
  "value": { /* 按 kind，已脱敏、已剥离本机易变字段 */ },
  "tombstone": false,
  "hash": "sha256:<hex(canonical(value))>"    // 规范序列化：键排序、无空白、UTF-8；用于去重/幂等
}
```
- 规范序列化：对 `value` 做 JS 对象键递归排序后 `JSON.stringify`（无空白），`sha256` 十六进制。
- 去重：apply/写入前按 `key+hash` 跳过；同 `key` 不同 `hash` → 进入合并逻辑（§3.3）。
- 校验：`schema` 必须 `pi-relay/v1`；`kind` 必须在 `KINDS` 表；`namespace.deviceId` 必须匹配写者；`hash` 必须复算一致；`value` 不得含禁用键（§3.4）；单对象 `value` ≤ 256KB。

### 3.2 首版 adapter 清单（6 个；字段名均来自实测样本）

**统一约定**：所有 adapter 的 `canWriteLocal = false`（v1 唯一值）。每个 adapter 的 `sizeLimit`：单对象 `value` ≤ 256KB；单输入文件/行超限截断/跳过；`skipped_big`/`skipped_type` 计入 `sync --json`。

#### (1) `auto-next` → kind `auto.next`｜scope `shared`（有 `cwd` 时 `project` 派生）
- 源：`~/.pi/agent/state/auto/next/*.json`（实测 1 个；`next.archived-*` 不读）。
- 实测字段：`version, at, pid, procStart, sessionId, cwd, next, todo, human`。
- `key = value.sessionId`（**实测文件名 stem 与 sessionId 不同**：`bd3390e5.json` 内 `sessionId=af9e0ccb-e506-4115-95c2-8e73da7a58a7`）；缺失时才回退文件名 stem 并标 `keySource:"filename"`（不确定项）。
- `value`：`{version, at, sessionId, cwd, project, next, todo, human}`；**剥离** `pid, procStart`；`next/todo/human` 各 `clip(4000)`；`project = basename(cwd)`。
- 合并：**LWW** `(at, deviceId)`（同 `at` 用 `deviceId` 字典序 tiebreak）。
- 输入上限：单文件 ≤ 64KB，超出跳过（`skipped_big`）。空/0 字节文件跳过。
- 写回：否。

#### (2) `auto-session` → kind `auto.session`｜scope `device`
- 源：`~/.pi/agent/state/auto/session-*.json`（实测 **11 个**，含多个 **0 字节**文件：`session-327257.json`、`session-3880646/54/55.json` → 必须跳过 0 字节）。
- 实测字段：`pid, cwd, sessionId, keepAlive, rounds, outcome, phase, startedAt, updatedAt, procStart`，可选 `handoffPercent, contextPercentMax`。
- `key = sessionId`；`value`：`{sessionId, cwd, keepAlive, rounds, outcome, phase, startedAt, updatedAt, handoffPercent?, contextPercentMax?}`；**剥离** `pid, procStart`。
- 合并：**device-scoped**（不同设备不合并）；`sync` 内同设备同 key 按 `updatedAt` LWW 留本地最新。
- 上限 4KB。

#### (3) `session-index` → kind `session.index`｜scope `shared`
- 源：`~/.pi/agent/sessions/**/*.jsonl` **只流式读尾**（不整文件读入内存；沿用现有 `sessionTail` 的行解析逻辑：`type=session` 行取 `cwd,id`；`type=message` 行取 `message.role/content`、`timestamp=envelope.timestamp`）。
- **硬排除**：`**/subagent-artifacts/**`（实测单目录 111M/180M/352M）；单文件 > 64MB 只读末 256KB；只扫 `mtime` 在游标之后且窗口 ≤ 72h 的文件，单轮上限 200 文件（`cap` 可配）。
- `key = sessionId`（`type=session` 的 `id`，缺失则文件名后缀）；`value`：`{sessionId, cwd, status, lastActivity, live, firstUserText, last_user, last_assistant, messages}`；`firstUserText/last_user` 截 **120** 字符、`last_assistant` 截 **200**（沿用 `buildSessionRows` 的 `mdCell` 值域）；跳过 `trimStart().startsWith('<project_instructions')` 的 user 文本；不落 jsonl 原文、不落 tool 输出。
- `status/live`：本机无 live 信息时按 `lastActivity` 判（`live` 仅由 pi-hub `/v1/sessions` 可选叠加，v1 默认 false，不做网络查询）。
- 合并：**LWW** `(lastActivity, deviceId)`；scope `shared` 但 `cwd` 为本机路径（只能做「可见/引用」，不自动映射；`views` 不做路径改写）。
- 写回：否。

#### (4) `session-history` → kind `session.history.meta`｜scope `device`
- 源：`~/.pi/agent/session-history/*/meta.json`（实测 **2** 个目录；1.7MB 总量）。
- 实测字段：`v, sessionFile, dev, ino, size, updatedAt`。
- `key = <哈希目录名>`；`value`：`{v, sessionFile, size, updatedAt}`；**剥离** `dev, ino`（本机 inode）；`shadow.jsonl` **不传**（里程碑 2 opt-in）。
- 合并：device-scoped（不跨机合并）。
- 上限 1KB/对象；扫描上限 1000 目录/轮。

#### (5) `handoff-pointer` → 两个 kind｜`handoff.pointer`(device) + `handoff.link`(shared)
- 源 A：`~/.pi/agent/state/agent-handoff/last-handoff.json`（实测字段 `at, fromPid, fromSessionId, cwd`）+ `~/.pi/agent/agent-handoff.json`（实测 `{minBriefChars:40, kickoffMode:"pointer"}`）。
  → kind `handoff.pointer`，**scope `device`**，`key = "last"`；`value = {at, fromSessionId, cwd, kickoffMode, minBriefChars}`；**剥离 `fromPid`**；`briefs/` 正文不采（`state/agent-handoff/briefs` 体积大）。
- 源 B：`~/.config/pi-hub/handoffs.json` → `links`（实测 **169** 条，`{<linkId>: {parentId, parentRelation, relation, at}}`，文件 46KB）。
  → kind `handoff.link`，**scope `shared`**，`key = <linkId>`；`value = {parentId, parentRelation, relation, at}`。
- 合并：`handoff.pointer` LWW `(at, deviceId)`；`handoff.link` **只增/幂等 OR-Set**（同 key 同 hash 跳过；不改父链）；link 更新用新 rev 追加。
- 写回：否（v1 不改 `handoffs.json`）。
- 不确定项：`handoffs.json` 未来若把 links 改为数组需兼容（当前实测为 `dict`）。

#### (6) `taskboard` → 三个 kind｜`taskboard.task`(shared/project) + `taskboard.lease`(shared/project) + `taskboard.dep`(shared)
- 源：`~/.pi/agent/state/taskboard/board.db`（实测 3.32MB，SQLite；**只读打开** `node:sqlite` `DatabaseSync({readOnly:true})`，不复制 `.db/.db-wal/.db-shm`；不可写；无 WAL 文件时仍只读）。
- 实测表（18 张，含 4 张 FTS 影子表）与行数：`tasks` 274 行 / 33 列、`task_deps` 126、`leases` **0**、`reservations` 0、`resource_caps` 2、`resource_locks` 0、`events` 2016、`board_config` 18、`task_notify` 123、`notify_outbox` 0、`entries` 670（FTS）、`task_members` 0。
- `taskboard.task`：`key = tasks.id`（`t-YYYYMMDD-xxxxxx`）；`value` 取列：`id, board, cwd, title, spec, role, state, priority, seq, progress, max_attempts, attempt, version, idem_key, created_by, created_at, updated_at, finished_at, result_summary, result_json, last_error, needs, queue_reason, locks_json, level, due_at, expires_at, progress_note, archived_at, acceptance, checkpoints_json`；**剥离 `last_token`**；大文本列截断（`spec` 2000、`result_summary` 1000、`result_json/locks_json/checkpoints_json/acceptance` 2000、`last_error` 500，截断标 `truncatedFields`）；`locks_json` 若含 `token` 键 → 出口 redact 置空（不确定：未逐行读，需 redact 兜底）。
- `key`/合并：**行级 CAS**：以行为 `version` 做乐观锁；只接受 `remote.version > local.version` 且差 1；两边都从同一 base 改到 `version+1` → 冲突，两版留 `objects/`，冲突元数据写 `state/conflicts/taskboard.task/<id>.json`；终态（`done/cancelled/archived`）只接受同 id 终态，不静默回退。
- `taskboard.lease`：`key = task_id`（实测 0 行，schema 为 `task_id, attempt, token, owner, session_id, pid, proc_start, host, claimed_at, heartbeat_at, expires_at, ttl_sec`）；`value = {task_id, attempt, owner, session_id, host, claimed_at, heartbeat_at, expires_at, ttl_sec, declarations:[{deviceId, owner, expiresAt}]}`（**剥离 `token, pid, proc_start`**）；合并 **OR-Set + TTL**（带 `expires_at`，过期淡出；同 task 多设备声明 → 冲突告警不抢锁）。
- `taskboard.dep`：`key = "<task_id>__<depends_on>"`；`value = {task_id, depends_on}`；**只增**（126 行）。
- 只读导出，不写 `board.db`；`events` 2016 行、`entries` 670 行、`POINTER.md`/`boot-state.json`/`briefs/` 首版不采（派生/体积，里程碑 2 opt-in）。
- 上限：单对象 256KB；行数上限 5000/轮（超出游标续扫）。

### 3.3 暂缓/opt-in（v1 不实现，仅登记）

| adapter | kind | 何时开 | 原因 |
|---|---|---|---|
| `session-locks` | `session.lock` (device) | 里程碑 2 | 实测 1 个 lock；设备租约只读声明，价值低 |
| `session-integrity` | `session.integrity` (device) | 里程碑 2 | 实测 65 owners（含 `token,pid,instance,startTime`，脱敏后只剩 `sessionFile,cwd,mode,claimedAt`） |
| `mailbox-item` | `mailbox.item` (shared) | 里程碑 2 | 只元数据；正文按需取或拒传 |
| `ui-state` | `ui.state` (device) | 里程碑 2 | 实测 `session-pins.json`/`session-unread.json`/`pi-package-dismissals.json`；device scope；排除 `sessiond.sock` |
| `plans/reports/missions` | `plan.entry/report.entry/mission.entry` | 里程碑 2 | 3.5M/7.6M/25M（2275 index）；allowlist 收，默认拒 `cleanup-*` |
| `wechat-queue` | `wechat.queue` (device) | 里程碑 2 opt-in | 严格排除 `credentials/fresh-login/login/login.fifo/gateway.log` |
| `memory-untracked` | `memory.note` | 里程碑 2 | 先 `git check-ignore`，只补 git 漏掉的 |
| `auto-runtime` | —（不传） | 永不 | `waiting/heartbeat/boot-*/bg/takeover/timers`、`audit.log` 全为易变运行态 |

### 3.4 安全/脱敏规则（全部 adapter 出口统一过）

- 字段黑名单（递归、大小写不敏感）：`pid, procStart, proc_start, ownerPid, owner_pid, bootId, boot, startTicks, startTime, host`（仅当为设备本地 host 字段）+ `token, last_token, secret, password, passwordHash, credential, authorization, cookie, api_key, apiKey, private_key, secretKey, publicKeyPem, tokenSha256, fingerprint` + `initialId, ino, dev, instance, instanceId, tmux, bootSession`（按 kind 覆盖，`dev/ino` 只对 `meta.json` 剥）。
  - 说明：`host` 只对「租约/lock 类」剥，`mailbox.presence` 的 `host` 实测不存在（不确定：未来版本出现则剥）。
- 值模式黑名单（命中即替换 `"[redacted]"` 并把字段记入 `redactedFields`）：`-----BEGIN .* PRIVATE KEY-----`、`sk-[A-Za-z0-9]{20,}`、`gh[pousr]_[A-Za-z0-9]{20,}`、`AKIA[0-9A-Z]{16}`、`token.※` 连续 32 位 hex（`mailbox/presence/*.json` 实测 `token` 是 32 位 hex，必须先字段剥离，模式兜底）。
- 路径黑名单（不采、不读）：`~/.pi/agent/auth.json`、`~/.pi/agent/trust.json`、`~/.pi/agent/mcp.json`、`~/.pi/agent/settings.json`、`~/.pi/agent/models-store.json`、`~/.pi/wechat/{credentials,fresh-login,login}.json`、`login.fifo`、`~/.config/pi-hub/{token,admin.json,ops-auth.json,hub.env}`、`*.bank`、`*.sqlite`、`*.db-wal`、`*.db-shm`、`*.sock`、`*.fifo`、`*.log`（只留计数）、`subagent-artifacts/`、`node_modules/`、`.git/`、`install/`、`_archive/`。
- 符号链接不跟随；所有源路径归一后必须落在 `[pi].*` 白名单根内（防 `../` 逃逸）。
- `--json`/doctor/日志不打印 token：只打 `has_token:true/false`。

---

## 4. CLI 子命令契约（D）

通用：`--json` 对所有命令有效（stdout 单 JSON）；`--config/--config-dir/--data-dir/--state-dir/--quiet/-n` 沿用现有解析器。退出码：`OK=0`、`FAIL=1`、`USAGE=2`（新增 **`DEGRADED=3`**：网络/远端不可达但本地进度完整保留，用于 `sync`，不写进旧命令）。副作用四元组 = `来(写数据仓 / 写 state / 联网 / 写 systemd)`。

| 命令 | 状态 | 输入/选项 | 输出（`--json` 形状） | 退出码 | 四元组 |
|---|---|---|---|---|---|
| `init` | 扩展 | `--remote <url>` 可选；无网 | `{ok, device_id, epoch, config_path, data_dir, created:{config,data}}`；创建 config.toml（含 `[device].id`）、registry.tsv、lanes.tsv、数据仓目录（`git init`, orphan 分支 `sync/v1` 名） | 0 / 2 | 否 / 否 / 否 / 否（写配置） |
| `doctor` | 扩展 | `--json` | `{ok, device:{id,aliases,source}, hub_device_id, paths:{...四分离}, legacy:{repo_dir,readable}, adapters:{enabled,counts}, config_sources, checks:[{name,ok,detail}]}`；新增 checks：`device_id_set`、`state_dir_separate`、`legacy_fallback_ok`、`hardcode_gate`（只读） | 0 / 1 | 否 / 否 / 否 / 否 |
| `sync` | **新增** | `--dry-run/-n`、`--kind <k>`、`--adapter <id>`（别名 `--adapter`）、`--pull-only`、`--push-only`、`--no-net`、`--force` | `{ok, degraded, device_id, epoch, ran:[adapter], written, skipped_big, skipped_type, redacted_fields, conflicts, manifest:{seq,before,after}, pull:{rc}, push:{rc,remotes}}` | 0 / 3 / 1 / 2 | **是 / 是 / 是** / 否 |
| `export` | **新增** | `--kind <k>`、`--adapter <id>`、`--out <dir|->`、`--json` | `{ok, objects:[对象信封], count, out}`；不写数据仓、不联网（用于备份/检查/测试夹具） | 0 / 2 | 否 / 否 / 否 / 否 |
| `import` | **新增** | `--kind <k>`、`--key <k>`、`--from <dir>`、`--dry-run`、`--json` | `{ok, refused:true, reason:"read-only-mirror", would_apply:[{kind,key,target}]}`（本轮全拒，`--dry-run` 只列清单） | 1（refused） / 0（dry） / 2 | 否 / 否 / 否 / 否（v1 不落盘） |
| `resolve` | **新增** | `--list`、`--kind <k> --key <k>`、`--pick <hash|local|remote>`、`--json` | `{ok, conflicts:[{kind,key,versions:[{hash,at,deviceId}],winner}], resolved}`；只改 `views/` + `state/conflicts/` | 0 / 1 / 2 | 是（views）/ 是（conflicts）/ 否 / 否 |
| `status` | 扩展 | `--probe`、`--json` | 现有字段 + `{objects:{by_kind,devices,count}, views:{count,conflicts}, manifest:{seq,epoch}, adapters, legacy:{...}}` | 0 / 1 | 否 / 否 / 可选（仅 --probe） / 否 |
| `selftest` | 扩展 | `--json` | 现有 11 项 + 新增对象/脱敏/命名空间/LWW/幂等 阴性用例（见 §5 门禁） | 0 / 1 | 否 / 否 / 否 / 否 |
| `install` | 扩展 | `--with-sync`、`--enable`、`--unit-dir` | 渲染既有 4 个 unit（save/night/take/close）+ 可选 `pi-relay-sync.{service,timer}`；不写死入口 | 0 / 1 | 否 / 否 / 否 / 是 |
| `save` | 沿用 | 不变 | 不变（`status/<deviceId>.json` 新写时用 deviceId；旧 host 名只读回退） | 0/1/2 | 是 / 是 / 是 / 否 |
| `harvest` | 沿用 | 不变 | 不变（ssh lane 双机语义） | 0/1/2 | 否 / 是 / 是 / 否 |
| `take` | 沿用 | 不变 | 不变（`POST /v1/handoff`） | 0/1/2 | 否 / 是 / 是 / 否 |
| `close` | 沿用 | 不变 | 不变（写 notes） | 0/1/2 | 是 / 是 / 是 / 否 |
| `inbox` | 沿用 | 不变（拼写 `inbox`） | 不变 | 0/1/2 | 否 / 是 / 否 / 否 |
| `pullself` | 沿用 | 不变 | 不变 | 0/1 | 否 / 是 / 是 / 否 |

> 注：上表 `install` 默认不带 `--with-sync`，且在本次任务里**不动** `~/.config/systemd/user/` 现有单元（实测仅有 `pi-relay-save.timer/service`、`pi-relay-inbox.timer/service`、`pi-hub.service`）。

---

## 5. 实施切分（E）：4 个并行 lane（互不写冲突）

> 共同约束：不修改 `~/pi-relay` 活仓、不跑 `install --enable`、不联网、不加硬编码（`/home/`, `xuqianhui`, IP, `git.ustc.edu.cn`）。所有 lane 的测试放 `packages/pi-relay-core/test/<唯一名>.test.mjs`，不共用文件；`packages/pi-relay-core/test/{locks-init,protocol-config,status-inbox}.test.mjs` **只读不改**。

### Lane 1 — 协议与对象模型（protocol）
- **文件范围**：`packages/pi-relay-protocol/`（`index.mjs` + 新增 `objects.mjs`、`adapters.mjs`、`config-keys.mjs` 视需要）；`packages/pi-relay-core/test/object-schema.test.mjs`（新）。
- **交付**：对象信封常量与校验（`validateObject`、`canonicalize`/`objectHash`）、`KINDS` 表与合并策略枚举、`EXIT.DEGRADED=3`、`COMMANDS` 新增 `sync/export/import/resolve` 四元组、`SECTION_KEYS` 增加 `device/sync/writeback/legacy` 与 `data.branch`、`pi.agent_dir/taskboard_db/session_history_dir/mailbox_dir/pi_hub_dir/handoff_state_dir`、`LEGACY_ENV_MAP` 增加新 env、`resolveDeviceId`/`deviceAliases` 归一函数、fixtures `test/fixtures/objects/*.json`。
- **验收命令**：`node --test packages/pi-relay-core/test/object-schema.test.mjs`。
- **跑通判据**：所有现有 test（3 个文件）+ 本 lane 测试全绿；`validateObject` 对「未知 kind / 错 schema / hash 不符 / 缺 namespace」全部拒；`EXIT.DEGRADED===3`；`validateConfig` 接受 §2.5 新键且旧键不警告。

### Lane 2 — 适配层（新包 pi-relay-adapters）
- **文件范围**：新增 `packages/pi-relay-adapters/`（`package.json`、`index.mjs`、`lib/redact.mjs`、`lib/scan.mjs`、`lib/sqlite.mjs`、`adapters/{auto-next,auto-session,session-index,session-history,handoff-pointer,mailbox-presence,taskboard}.mjs`、`test/fixtures/*`）；`packages/pi-relay-core/test/adapters.test.mjs`（新）。**不改** protocol/core/cli。
- **交付**：每个 adapter 导出 `{id, kinds, scope, canWriteLocal:false, listLocal(), toObjects()}`；`redact()`；`readTasks/readLeases/readDeps` 只读 SQLite（`node:sqlite`，失败回退 `sqlite3 -readonly` CLI）；只读文件扫描 + 尾读；0 字节跳过；`skipped_big/skipped_type/redactedFields` 计数。
- **验收命令**：`node --test packages/pi-relay-core/test/adapters.test.mjs`。
- **跑通判据**：夹具（含 `auth.json` 假 token、9MB 文件、`subagent-artifacts/`、含 `pid/procStart/token` 的 presence、0 字节 session、含 `<project_instructions>` 的 jsonl）产出：token 串 0 命中；`pid/procStart/token/fromPid/dev/ino` 不在 `value`；`session.index` 文本截断 120/200；taskboard 只读不改 `.db`（fixture 复制后校验 hash 未变）；6 个 adapter 全部可 `listLocal`（真实样本只跑读，不写）。

### Lane 3 — 同步引擎与合并（core）
- **文件范围**：`packages/pi-relay-core/sync/{store,manifest,merge,views,engine}.mjs`（新）；`packages/pi-relay-core/commands/{sync,export,import,resolve}.mjs`（新）；`packages/pi-relay-core/config.mjs`（加 `device/sync/writeback/legacy` 解析与 `paths` 新字段）；`packages/pi-relay-core/selftest.mjs`（加用例）；`packages/pi-relay-core/test/sync-merge.test.mjs`（新）。
- **交付**：`writeObjects`（只写 `objects/<kind>/<deviceId>/`）、`buildViews`（按 §3.2 策略合并、冲突双留+元数据）、`readManifest/writeManifest`（seq 水位、adapter cursor、capabilities）、`syncEngine`（pull → adapters → objects → views → `git add` 仅自身路径 → `pull --rebase --autostash` → push 3 次重试；失败 `rc=3` 降级；0 字节 object 校验复用 `publish.mjs::emptyObjects`）、`withLock(stateDir,'sync')`、`journal` 落 `state/journal-<deviceId>.jsonl`；`import` refused 语义；`resolve` 选胜者重算 views。
- **验收命令**：`node --test packages/pi-relay-core/test/sync-merge.test.mjs`。
- **跑通判据**：夹具上两设备写同 kind 同 key → 各自目录落盘，views 出赢家且两版可追溯；第二次 `sync` 0 新对象；改 1 个 next 文件 → 仅 +1 对象且 hash 去重；taskboard 同 task 双 `version+1` → 进 conflicts 不静默覆盖；0 字节 object/截断 tmp 被剔除；断网返回 3 不丢本地；并发两个 sync 第二个 `LockBusyError`（退出 0）。

### Lane 4 — CLI 契约与集成（cli + docs/tests/install）
- **文件范围**：`packages/pi-relay-cli/{bin/pi-relay.mjs,index.mjs,package.json}`；`packages/pi-relay-core/commands/{status,doctor,init}.mjs`；`packages/pi-relay-core/commands/install.mjs`（仅加渲染）；`scripts/check-hardcode.mjs`（TARGETS 加 `packages/pi-relay-adapters`、`packages/pi-relay-protocol` 目录）；root `package.json`（workspaces 已有 `packages/*`，若需调整 test glob 才动）；`packages/pi-relay-adapters/package.json`（依赖声明，若 lane2 未建由 lane4 补）；`packages/pi-relay-core/test/cli-contract.test.mjs`（新）。
- **交付**：`parseArgv` 新增 `--kind/--adapter/--pull-only/--push-only/--out/--from/--pick/--list/--with-sync/--no-net`；`usage()` 更新；4 个新命令框架接入；`status --json` 加对象/views/manifest 段；`doctor --json` 加 `device/adapters/legacy` 检查项；`init` 生成 `[device].id`（`crypto.randomUUID()`）与 `[data].branch="sync/v1"`；`check-hardcode` 覆盖新包。
- **验收命令**：`npm test && npm run selftest && npm run check:hardcode` + `node packages/pi-relay-cli/bin/pi-relay.mjs doctor --json`。
- **跑通判据**：`selftest` 全绿（含新用例）；`check:hardcode` 0 命中且文件数 > 现 13 个；`doctor --json` 输出 `device.id`（稳定 UUID）、四分离路径、`legacy.readable=true`；`--help` 列出新命令；`init` 在临时 HOME 可重复跑且第二次不换 `device.id`。

### Reviewer 复核门禁（合并前必过，逐项对应夹具）

| # | 门 | 核对方式 | 期望 |
|---|---|---|---|
| G1 | **默认拒绝凭据** | 夹具在 `auth.json`/`wechat/credentials.json`/`pi-hub/token`/`mcp.json` 放假串 → `sync --dry-run --all` + `grep -r <串> <objects dir>` + `--json` 输出 | 0 命中；日志/`--json` 无明文；`redact()` 命中记 `redactedFields` |
| G2 | **大件/类型过滤** | 9MB 文件 + 2MB `.db` + `subagent-artifacts/` + 0 字节 session | `skipped_big`/`skipped_type`；无 blob 产生；taskboard 不复制 `.db` |
| G3 | **剥离 pid/procStart/token** | 用实测字段名构造 presence/next/session/lock 样本 | `value` 无 `pid/procStart/token/fromPid/dev/ino`；`key` 是 `sessionId` 非 `pid` |
| G4 | **命名空间隔离** | 两个 `deviceId` 写同 kind 同 key | 各自 `objects/<kind>/<id>/`；`git add` 路径只含自身 deviceId；`views/` 独立 |
| G5 | **LWW 与冲突双留** | 构造 LWW 冲突 + taskboard CAS 冲突 | 两版留 `objects/`；`views/` 取赢家并写 conflict 元数据；`state/conflicts/` 有记录；`resolve --pick` 生效 |
| G6 | **只读镜像不写本机** | 对比 `sync` 前后 `~/.pi/agent`（夹具 HOME）文件 hash；`import` 调用 | `~/.pi/agent` 0 改动；`import` 返回 `refused:true, rc=1`（除 `--dry-run`） |
| G7 | **幂等增量** | 连跑两次 `sync`，改一个 next 文件再跑 | 2nd 0 新对象；3rd 仅 +1 且 hash 一致；manifest `seq` 单调；0 字节 object 校验生效 |
| G8 | **无硬编码** | `npm run check:hardcode`（覆盖 adapters/protocol 新目录） | 0 命中；新包也扫 |
| G9 | **旧数据仓兼容** | `status`/`doctor` 读旧 `~/pi-relay` 夹具（`status/{pc,xuqianhui}.json`、`next/`、`sessions/`、`notes/`） | 可读出；不写旧命名空间；不新增 `status/xuqianhui.json`；不 force push |
| G10 | **四分离/无 state 入仓** | `git -C <data-repo> ls-files \| grep -E '\.lock\|journal\|^state/'` | 0 命中；数据仓只有 `objects/ views/ sync/`（bits/ blobs 空） |
| G11 | **2 项回归** | 原 3 个测试文件 + 原 selftest 11 项 | 全绿未改语义 |

---

## 6. 风险与回滚（F）

### 6.1 不碰旧 timer / 活仓时的回滚路径

- **前置**：本次实施**不**执行 `install --enable`；实测现有 systemd 单元在 `~/.config/systemd/user/`（`pi-relay-save.timer` 每 10 分钟、`pi-relay-inbox.timer` 每 6h、`pi-hub.service`），不动。旧仓 `~/pi-relay`（remote `origin=git@git.ustc.edu.cn:xqh/pi-relay.git`，main 分支 27 文件，`status/{elden,pc,xuqianhui}.json`）不动。
- **回滚 = 纯删除**：
  1. 停/不装新单元（若已装：`systemctl --user disable --now pi-relay-sync.timer`）；
  2. 删 `~/.config/pi-relay` 新增段（或整文件，回到旧 init 模板）；
  3. 删 `~/.local/share/pi-relay/repo`（新数据仓）与 `~/.local/state/pi-relay/{journal-*,conflicts}`；可选 `git push origin :sync/v1` 删远端分支（不 force、不碰 main）；
  4. 旧 `~/pi-relay` 原样，旧 timer 原样 → 系统回到实施前状态（旧代码不用回滚）。
- **命名分裂处理**：`status/pc.json` 与 `status/xuqianhui.json` 实测并存（均 23 仓）；`next/{pc,xuqianhui}`、`sessions/{pc,xuqianhui}` 同。**新写永用 `deviceId`**；读用 `hostNamespaceNames` 别名候选（`pc,uqixianhui → deviceId`）；旧三份文件**不删不合并**；`doctor` 打印归一行；若需清理，另起一命令（不在 v1），保留 tombstone。`wip/<host>` 分支由旧 `save` 维护，对象层不碰；若历史分叉，旧流程继续按 `DESIGN.md` 手工 cherry-pick。
- **不 force push**：数据仓沿用 `pull --rebase --autostash` + 3 次重试；rebase 失败 aborted 返回非 0，不留半写。

### 6.2 主要风险与缓解

| 风险 | 缓解 |
|---|---|
| `node:sqlite` 在 Node 22.19 是实验 API（会有 ExperimentalWarning） | Lane 2 用 `import('node:sqlite')` 动态加载，失败回退 `sqlite3 -readonly` CLI；测试夹具覆盖；只读打开 `mode=ro`，**绝不复制/写** |
| 会话 4.7G 扫一轮慢/吃 IO | 尾读 + `mtime` 游标 + `cap=200` + 跳过 `subagent-artifacts`（实测 111M/180M/352M）+ 单文件 64MB 上限；首版只跑 `sync` 间隔（分钟级），不常驻 |
| taskboard `board.db` 可能被活进程加锁/改 | 只读 connection + `busy_timeout`；只做 SELECT；行数上限 5000/轮，超出游标续扫；失败 → `degraded`（退出 3），不阻塞 |
| object 文件名/主键冲突（pid 作 key 的历史存在） | 显式 `key=sessionId`；`fileKey=encodeURIComponent`；主键长度 ≤200；测试夹具覆盖 |
| 0 字节 object / 半写（旧事故 2026-12-16） | 写入用 tmp+rename；publish 前 `emptyObjects` 校验；object `hash` 复算；`journal` 可重放 |
| `views/` 反复重建产生 git 噪声 | views 只在变化时写；同内容 hash 跳过；提交消息统一 `sync(<deviceId>): objects <n> views <m>` |
| npm publish 缺 registry 凭据 | 本轮交付用 `npm pack` tarball 本地安装（`npm i -g ./pi-relay-cli-*.tgz`）；registry 属外部凭据门，留待用户 |
| 命名分裂 vs 别名 | §6.1；只读回退 + 写用 deviceId；不自动改旧文件 |

---

## 7. 证据索引（本次只读复核）

- 仓内骨架：`packages/pi-relay-protocol/index.mjs`（215 行，`DEFAULTS/COMMANDS/LEGACY_ENV_MAP/validateConfig`）、`packages/pi-relay-core/{config,gitops,publish,shared-data,locks,util,selftest}.mjs`（426/268/148/328/67/131/115 行）、`packages/pi-relay-core/commands/*.mjs`（10 个）、`packages/pi-relay-cli/bin/pi-relay.mjs`（170 行）、`scripts/check-hardcode.mjs`（目标仅 protocol/index+core+cli/bin）、`packages/pi-relay-core/test/`（3 个：`locks-init`、`protocol-config`、`status-inbox`）、root `package.json`（`test=node --test packages/pi-relay-core/test/*.test.mjs`、`engines node>=22.19`、workspaces `packages/*`）。
- 旧活仓：`~/pi-relay`（`git remote -v`=ustc；branch=main；`git ls-files`=27；`relay.tsv` 19 行含 `pi-agent-config ~/.pi/agent config`；`lanes.tsv` 5 行 usb/campus/tailscale；`status/{elden,pc,xuqianhui}.json`：pc 23 仓、xuqianhui 也在；`next/{pc,xuqianhui}/`、`sessions/{pc,xuqianhui,elden}/`、`notes/`；`.gitignore=.state/ *.pyc __pycache__/`；`DESIGN.md` 通道分工表）。
- systemd（只读）：`~/.config/systemd/user/` 有 `pi-relay-save.{timer,service}`、`pi-relay-inbox.{timer,service}`、`pi-hub.service`；`systemctl --user list-timers` 见 save 每 ~10min、inbox 每 ~6h。
- 真实存面（仅结构/键名/数字，未读凭据正文）：`~/.pi/agent/.gitignore` 白名单、`state/auto/next/bd3390e5.json`（`sessionId=af9e0ccb-…`）、`state/auto/session-{3759532,931002}.json`（含 `handoffPercent:20.2938`、`contextPercentMax`）、0 字节 `session-327257.json`、`waiting/1272361.json`（`entries:[]`）、`state/agent-handoff/last-handoff.json`、`agent-handoff.json`、`mailbox/presence/3759532.json`（`token` 32hex、`procStart:"3130756"`）、`mailbox/state/delivered-ids.json`、`session-history/*/meta.json`（`dev:66306, ino:33444866, size:985193`）、`session-integrity/owners/*.owner.json`、`session-locks/*/owner.json`、`state/taskboard/board.db`（18 表 + 行数）、`~/.config/pi-hub/{devices.json,handoffs.json,settings.json}`（20 设备 / 169 links / settings keys）、`~/.pi-web/`（3 个 json + sock + plugin-data）、`~/.pi/{plans,reports}`、`missions/{index,projects}`（index 2275）、`sessions/` 184 目录 + 最大 1.2G/662M/626M/524M/422M + `subagent-artifacts` 352M/180M/111M。
- 体量（`du -sh` 2026-12-22）：sessions 4.7G、state 18M（auto 6.7M、taskboard 5.2M、agent-handoff 2.1M、session-index 36K、handoffs 12K、session-spawn 1.6M）、mailbox 8.1M、session-history 1.7M、session-integrity 2.7M、session-locks 12K、missions 25M、plans 3.5M、reports 7.6M、`~/pi-relay` 21M。

---

## 8. 一句话拍板摘要（供 10 行回报）

1. D1 数据仓：新建 `~/.local/share/pi-relay/repo`，orphan 分支 `sync/v1` 推既有 `pi-relay.git` remote；旧 `~/pi-relay` 只读回退。
2. D2 首版：6 个 adapter（auto-next / auto-session / session-index / session-history / handoff-pointer / mailbox-presence / taskboard 只读导出）；其余 opt-in。
3. D3 写回：默认只读镜像；`import` 显式且 v1 `writableKinds=[]`（全拒）。
4. D4 blob：`max_blob_mb=0`、对象 ≤256KB、截断摘要不产 blob。
5. D5 包：复用 `pi-relay-{protocol,core,cli}` + 新增 `pi-relay-adapters`；唯一 bin `pi-relay`；不引入 `pi-sync` 名。
6. D6 多设备：对象/数据仓支持 N 设备；传输首版只用 git，旧 harvest/take 仍双机。
7. D7 身份：新 UUID `device.id`（aliases 回溯旧名，`hub_device_id` 仅对账，不复用 pi-hub id）。
8. 布局：`objects/<kind>/<deviceId>/` + `views/<kind>/` + `sync/manifest-<deviceId>.json`；journal/lock/conflicts 在 state，不入仓。
9. 切分：4 lane（protocol / adapters / core-sync / cli）文件范围互不重叠；门禁 G1–G11。
10. 回滚：不装新 unit、不碰旧仓与旧 timer；删新配置段+新数据仓即可回到原样。
