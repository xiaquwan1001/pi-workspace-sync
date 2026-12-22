# pi-sync 设计文档：pi 特化的分布式设备间进度同步工具

> 状态：立项设计草案（只读审计 + 设计，未改 `~/pi-relay` 活仓、未部署、未发消息）
> 审计机：PC（hostname `xuqianhui`，桌面机；territory 别名见 §3）。数据为 2026-12-22 实测体量（`du -sh` / schema 抽样，未读凭据正文、未批量读会话内容）。
> 读者：用户、pi-relay / pi-hub / pi-agent-config 维护者。

---

## 0. 一句话定位

**pi-sync 是 pi 的「进度同步面」：以对象模型描述 `~/.pi/agent` 及周边运行态中 git 同步覆盖不到的进度（运行态、索引、DB、邮箱、交接指针、未跟踪记忆/状态、会话进度、设备租约、凭据排除等），按设备命名空间做增量、可断点恢复、可合并的同步，并适配 pi 真实存储布局。**

它不替代 git：git 仍是代码与配置的权威中转；pi-sync 负责「git 装不下/不该装」的那一层，并与现有 pi-relay（传输/快照/调度）、pi-hub（运行时控制面）分工协作。

---

## 1. 审计：git 同步覆盖不到什么

### 1.1 现有 git 面（事实）

`~/.pi/agent` 本身是 git 仓 `pi-agent-config`（remote：`origin=github.com/xiaquwan1001/pi-agent-config`、`ustc=git.ustc.edu.cn:xqh/pi-agent-config`），**白名单式 `.gitignore`**，实测 260 个跟踪文件，覆盖且仅覆盖：

`AGENTS.md`、`settings.json`、`mcp.json`、`models.json`、`memory/`、`skills/`、`extensions/`、`patches/`、`bin/`、`scripts/`、`tablet-sync/`、`agents/`（+ 少量根文件）。近期提交多为 `chore(config-sync)`（定时同步配置/记忆/技能）。

另有 `~/.pi/agent/tablet-sync/`：宿主→平板 elden 的**配置对等面**（manifest 列 tier `base/cred/unit`，`--check/--apply`，经 y700-elden device-ctl ssh）。它是「配置侧一次性落位」，不是运行态双向进度同步。

**结论（直接证据）**：git 与 tablet-sync 覆盖的是**配置/技能/记忆/扩展/规则**（低churn、文本、可 diff）；以下全部**不进 git**（被 `.gitignore` 明确排除或未被白名单纳入），即 pi-sync 的真问题域。

### 1.2 实测未被 git 覆盖的存储面（本机 PC，2026-12-22）

| 路径 | 体量 | 现状（不入库原因/内容，仅结构） |
|---|---|---|
| `~/.pi/agent/sessions/` | **4.7 GB** | 184 个 `--cwd--` 目录；最大 `lobcorp-remake-rs` 1.2G、`pi-plugins` 662M、`pi-hub` 618M、`netease-mini-player` 524M、`Pili++` 422M；含 `subagent-artifacts`（`*.jsonl` 会话原文，隐私+大件） |
| `~/.pi/agent/state/` | 18 MB | 运行态根目录：`auto/` 6.7M（`next/`、`session-*.json`、`waiting/`、`heartbeat/`、`boot-done/`、`boot-consumed/`、`bg/`、`takeover/`、`timers/`、`audit.log*` 6M）、`taskboard/` 5.2M（**SQLite `board.db`** + `POINTER.md` + `boot-state.json` + `briefs/`）、`agent-handoff` 2.1M、`session-spawn` 1.6M、`upstream-gate` 676K、`pi-subagents-patch` 668K、`session-index/`、`handoffs/`、`gate-events/`、`cross-project-gate/`、`taskboard.db`（0 字节旧占位） |
| `~/.pi/agent/session-history/` | 1.7 MB | 每会话哈希目录：`shadow.jsonl` + `meta.json`（`v,sessionFile,dev,ino,size,updatedAt`） |
| `~/.pi/agent/session-integrity/` | 2.8 MB | `owners/`（`v,token,pid,instance,startTime,sessionFile,cwd,mode,claimedAt,updatedAt`）、`claims/`、`conflicts/`、`runtime/` — **会话归属/完整性锁** |
| `~/.pi/agent/session-locks/` | 12 KB | 锁目录 `*.lock/owner.json`（`v,pid,host,bootId,startTicks,instanceId,source,idleYield,sessionFile,acquiredAt,ownerPid`）— **设备租约** |
| `~/.pi/agent/mailbox/` | 8 MB | `inbox/<pid>/`、`pending/<uuid>/`、`presence/<pid>.json`（`pid,contractVersion,sessionId,sessionFile,cwd,name,mode,boot,tmux,busy,startedAt,heartbeatAt,token,procStart`）、`state/delivered-ids.json`、`logs/` — **邮箱/引用/投递状态** |
| `~/.pi/agent/missions/` | 25 MB | `index/<sha256>.json` + `projects/`（任务/项目索引） |
| `~/.pi/agent/npm/` | 4.9 MB | `package.json` + `node_modules/`（pi-auto-core、pi-source-gate 等）— **可重装，不属进度** |
| `~/.pi/plans/`、`~/.pi/reports/` | 3.5 MB / 7.6 MB | 跨项目 plan 与报告（文本，但不在 config 仓白名单） |
| `~/.pi/wechat/` | 8.4 MB | `credentials.json`/`fresh-login.json`/`login.json`（**凭据**）、`gateway.log` 8M、`sent/`、`inbox-queue/`、`pending-reply.json`、`heartbeat.json`、`sync.json`、`login.fifo` |
| `~/.config/pi-hub/` | — | `devices.json`（**设备身份**：`id,name,platform,publicKeyPem,tokenSha256,fingerprint,createdAt,lastSeenAt,revoked`）、`handoffs.json`（`links` 169 条：`parentId,parentRelation,relation,at`）、`boot-sessions.json`、`settings.json`、`handlets.json`、`sessions-inactive.json`、`workspaces-inactive.json`、`listen.json`、`token`/`ops-auth.json`/`hub.env`/`admin.json`（**凭据**） |
| `~/.pi-web/` | 20 KB+ | `session-unread.json`、`session-pins.json`、`plugin-data/`、`sessiond.sock`（**本机 UI 状态/socket**） |
| `~/.pi/agent/taskboard`（事件） | 5.2M | taskboard SQLite 表：`tasks`（含 `state,priority,seq,progress,attempt,last_token,version,idem_key,locks_json,acceptance,checkpoints_json,…`）、`task_deps`、`leases`（`task_id,attempt,token,owner`）等 — **DB + 租约** |
| `~/.pi/agent/agent-handoff.json` | 54 B | `minBriefChars,kickoffMode`（交接指针配置）+ `state/agent-handoff/last-handoff.json`（`at,fromPid,fromSessionId,cwd`） |

### 1.3 为什么 git 覆盖不到（归纳，直接证据支撑）

1. **高频运行态**：`state/auto/*` 秒级变化（pid/procStart/heartbeat），提交即爆炸。
2. **二进制 / DB**：`taskboard/board.db`（SQLite）、`*.db` WAL、`*.sock`、`login.fifo` — git 无法行级合并。
3. **大件/隐私**：sessions 4.7G，含 `subagent-artifacts`；把 jsonl 塞 git 会毁掉仓与隐私。
4. **凭据**：`auth.json`、wechat credentials、pi-hub token/ops-auth/hub.env、`mcp.json` 可能含密钥 — 必须**默认排除**。
5. **设备本地身份/租约**：`pid`,`procStart`,`bootId`,`startTicks`,`host`,`token` 等无法跨机复现；租约（`leases`、`session-locks`）只能在单设备生效，跨机同步的是**可见性/声明**而不是直接搬运。
6. **现有 pi-relay 的覆盖边界**：它只做「已登记 git 仓的 WIP 快照」「status/next/sessions 摘要投影」「notes 接力条」「harvest/take」；**不覆盖** taskboard DB、mailbox、handoff 指针、session-history/integrity/locks、missions、plans/reports、非注册项目、多设备（>2）、设备身份与命名空间治理、凭据与隐私过滤的通用对象模型。

---

## 2. 目标与边界

### 2.1 做什么
- 定义 **pi 进度对象模型**（typed, namespaced, versioned），把 §1.2 每个面抽象成 **adapter**（读→对象；对象→应用/投影）。
- **增量 + 断点恢复**：每设备自己的 outbox/序列，内容寻址 blob，幂等应用、可续传、可回滚（tombstone/版本）。
- **合并/冲突规则**按对象类型分流（见 §5）。
- **设备身份与命名空间**（见 §3），修掉现有 `pc`/`xuqianhui`/`elden` 命名分裂。
- **安全边界**：默认拒绝（allowlist）、凭据 denylist、大小/类型/隐私过滤。
- **适配层**：显式声明 pi 存储布局（路径、是否设备作用域、合并策略、脱敏、采样周期）。
- **分发**：npm 包 + 配置/数据/状态/缓存 XDG 四分离。

### 2.2 不做什么（非目标）
- 不做实时双向状态镜像（避免互踩 agent 中间态）；节奏为**心跳级**（分钟~小时），实时性交回 pi-hub。
- 不接管 pi-hub 的 live 调度/`POST /v1/handoff`/boot 白名单；不自动 merge/cherry-pick 对端代码分支。
- 不搬运会话原文大件（sessions 4.7G）：只同步**索引/摘要/可续传引用**，原文按需拉或走既有 rsync。
- 不传凭据；不同步可重装的 `npm/node_modules`、`.git` 镜像（`~/.pi/agent/git` 63M）、`install/` 339M 等。

---

## 3. 设备身份与命名空间

### 3.1 现有问题（直接证据）
- `~/pi-relay` 数据仓同时存在 `status/{elden,pc,xuqianhui}.json`、`next/{elden,pc,xuqianhui}/`、`sessions/{xuqianhui,pc,elden}/`：**主机名 `xuqianhui` 与逻辑 id `pc` 分裂**（`status/xuqianhui.json` 与 `status/pc.json` 并存，均为 23 仓）。`MIGRATION.md` 已列为待决项。
- `lanes.tsv`/`relay.tsv` 靠环境变量 `PI_RELAY_HOST`、第 4 列 `pc_path` 及主机名别名硬拼。
- pi-hub `devices.json` 已有更干净的设备记录（`id + publicKeyPem + fingerprint + revoked`），但**没有覆盖全部 pi 数据面**，且仅 pi-hub 自己消费。

### 3.2 设计
- **规范设备 id（canonical deviceId）**：`~/.config/pi-sync/config.toml` 的 `device.id`，**稳定 UUID**（首次 `pi-sync init` 生成，写不进 git），可带 `aliases = ["pc","xuqianhui"]`；不再用 hostname 当命名空间。
  - 可选与 pi-hub `devices.json` 对账：`device.id` 优先；若本地已有 pi-hub device，记录 `hub_device_id` 供交叉引用（不复制私钥）。
- **命名空间格式**：`by-device/<deviceId>/…`（数据仓内）。每一类对象都带 `{deviceId, scope}`：`device`（仅本机）、`shared`（跨设备可见的投影）、`project`（按项目/仓聚合）。
- **别名与历史兼容**：`aliases` 用于**只读回溯**历史 `by-host/<hostname>` 命名空间；写永远用 `deviceId`（`doctor` 打印归一结果；`status/xuqianhui.json` 之类不再新增）。首版保留 `by-host` 读回退，不删旧数据。
- **第二阶段可演进为多设备**（>2）：`deviceId` 天然支持 N 设备；现有 pi-relay 的双机 peer 逻辑变成「挑 N-1 个远端」。

---

## 4. 对象模型与同步包 Schema

### 4.1 双层结构
1. **对象（object）**：最小同步单元，UTF-8 文本/JSON（可 diff、可校验），字段由 `pi-sync-protocol` 定义。
2. **blob（内容寻址大件）**：仅当对象引用外部内容（如截断会话片段、报告附件）时，按 `sha256` 存 `blobs/<aa>/<sha256>`，对象内只存 `blobRef + size + mediaType + redaction`。默认不启用（超阈值/隐私面禁传）。

### 4.2 通用对象信封
```jsonc
{
  "schema": "pi-sync/v1",
  "kind": "auto.next|auto.session|taskboard.task|taskboard.lease|mailbox.presence|mailbox.item|handoff.pointer|session.index|session.history.meta|session.lock|memory.note|plan.entry|report.entry|mission.entry|ui.state|wechat.queue",
  "namespace": { "deviceId": "…", "scope": "device|shared|project", "project": "…|null" },
  "key": "稳定主键（kind 内唯一）",
  "rev": { "seq": 0, "at": "ISO", "baseRev": "父 rev 或 null", "origin": "deviceId" },
  "value": { /* 按 kind 的镜像；不含 pid/procStart/bootId 等本机易变字段 */ },
  "tombstone": false,
  "hash": "sha256(canonical(value))"
}
```
- **主键约定**：`auto.next`=`sessionId`；`auto.session`=`sessionId`；`taskboard.task`=`task.id`；`taskboard.lease`=`task_id`；`mailbox.presence`=`sessionId`；`mailbox.item`=`messageId`；`handoff.pointer`=`link.parentId→child`；`session.index`=`sessionId`；`session.history.meta`=`sessionHash`；`session.lock`=`sessionFile`；`ui.state`=`<file>`；`wechat.queue`=`messageId`。**绝不把 `pid` 当主键**（现有 `mailbox/presence/<pid>.json` 需 adapter 换成 `sessionId` 键）。
- **规范序列化**：键排序、浮点/时间规范、`hash` 用于去重/幂等（apply 同 `key+hash` 直接跳过）。
- **设备本地字段剥离**：`pid, procStart, bootId, startTicks, hostname, ownerPid, inode(dev/ino), socket 路径, token` 在 adapter 出口统一剔除（参考现有 `shared-data.mjs` 对 `pid/procStart` 的处理，扩充清单）。
- **命名空间**：`objects/<kind>/<deviceId>/<key>.json`（设备镜像）与 `views/shared/<kind>/<key>.json`（合并后共享视图）两层，写入只写本端设备镜像，视图由确定性合并函数生成（可重建，可丢弃）。

### 4.3 数据仓布局（共享 git 数据仓，默认与 pi-relay 数据仓同一 remote）
```
<data-repo>/
  objects/<kind>/<deviceId>/<key>.json     # 本端写入（每设备只写自己目录）
  views/<kind>/<key>.json                 # 合并派生（可重建，冲突冲突标记）
  blobs/<aa>/<sha256>                     # 可选；默认关闭
  sync/manifest-<deviceId>.json           # 设备清单：seq 水位、adapter 版本、能力位
  sync/epoch-<deviceId>.json              # 设备 epoch（重装/换机时递增）
  logs/journal-<deviceId>.jsonl           # 仅本端写：最近 N 条同步事件（用于断点核对；旧数据超期转 tombstone）
```
> 为什么用 git 仓而非自建服务：沿用现有 pi-relay 的「任意裸 git 远端皆可」+ 现有 USTC 通路；每端只写自己命名空间 → 天然无冲突；`views/` 属派生，冲突时以对象层为准重新生成。

### 4.4 适配层（pi 存储布局 → 对象）
`pi-sync-adapters` 用一张声明式登记表（`adapters.tsv` 或 protocol 内建表）描述每个面：

| adapter id | 源（本机） | kind | scope | 合并策略 | 过滤/脱敏 | 周期 |
|---|---|---|---|---|---|---|
| `auto-next` | `~/.pi/agent/state/auto/next/*.json` | auto.next | shared/project | LWW(at, deviceId) | 剔除 pid/procStart；透传 `pendingWork/inactive/nextWakeAt`；文本≤N 字符 | 10min |
| `auto-session` | `state/auto/session-*.json` | auto.session | device | LWW(updatedAt) | 只投影 `sessionId,cwd,keepAlive,rounds,outcome,phase,updatedAt,handoffPercent,contextPercentMax`（去 pid/procStart） | 10min |
| `auto-runtime` | `state/auto/{waiting,heartbeat,boot-*,bg,takeover,timers}` | （**不传**，仅本机） | device | — | 全部为易变运行态；最多投影 `waiting` 的 `entries` 摘要 | — |
| `taskboard` | `state/taskboard/board.db`（**SQLite**） | taskboard.task/lease | shared/project | 行级：按 `id` + `version` 乐观锁；lease 按 `owner` 集合 OR-Set；**绝不复制 .db 文件** | 导出 JSONL（id,board,cwd,state,priority,seq,progress,attempt,version,idem_key,owner,locks_json,updated_at），剔 token 本地字段 | 10min/事件 |
| `taskboard-pointer` | `state/taskboard/{POINTER.md,boot-state.json}` | taskboard.pointer | shared | 派生文件（可由 DB 重建） | 标派生、勿手改 | 10min |
| `handoff-pointer` | `state/agent-handoff/last-handoff.json` + `agent-handoff.json` | handoff.pointer | shared | LWW(at) + 链接行 OR-Set | 只指针（`at,fromSessionId,cwd`），不塞 brief 正文；briefs 体积大走 `reports` 引用 | 事件 |
| `session-index` | `sessions/**/*.jsonl`（**只流式扫尾**） | session.index | shared/project | LWW(lastActivity) | 只产摘要行（`sessionId,cwd,status,lastActivity,live,firstUserText[0:120],last_user[0:120],last_assistant[0:200]`）；**不落 jsonl**；跳过 `subagent-artifacts`、跳过超大文件（>阈值只读尾） | 10min |
| `session-history` | `session-history/*/{shadow.jsonl,meta.json}` | session.history.meta | device | 仅 meta；shadow 默认不传 | 去 `dev/ino`（本机 inode） | 10min |
| `session-integrity` | `session-integrity/{owners,claims,conflicts,runtime}` | session.integrity | device | 设备归属声明（只读可见，不跨机生效） | 去 `token,pid,instance,startTime` → 只留 `sessionFile,cwd,mode,claimedAt` | 事件/小时 |
| `session-locks` | `session-locks/*/owner.json` | session.lock | device | 设备租约**只读声明**，不参与他机锁 | 去 `pid,startTicks,ownerPid` | 事件 |
| `mailbox-presence` | `mailbox/presence/*.json` | mailbox.presence | shared | LWW(heartbeatAt) + TTL 过期 | 主键换 `sessionId`；去 `pid,procStart,token,tmux,boot` | 10min |
| `mailbox-item` | `mailbox/{inbox,pending,state/delivered-ids.json}` | mailbox.item | shared | 只同步**元数据**（id, 来源, 状态, 大小）；不搬消息正文/附件 | 正文按需另取或拒传；`delivered-ids` 属设备本地消费状态→device scope | 事件 |
| `memory-untracked` | `~/.pi/agent/memory/` 中未入 git 的（`.docs-health.json`, `*.bak*`, `MEMORY.md` 等若未跟踪） | memory.note | shared | LWW(at) | 先比对 `git check-ignore`，只补 git 漏掉的；规则/永不覆盖已入库文件 | 小时 |
| `plans/reports/missions` | `~/.pi/plans/`、`~/.pi/reports/`、`~/.pi/agent/missions/{index,projects}` | plan.entry/report.entry/mission.entry | shared/project | LWW + 只增不改对账 | 仅文本/JSON；大件跳过；`reports/cleanup-*` 等一次性目录默认不收（allowlist） | 小时 |
| `ui-state` | `~/.pi-web/{session-unread,session-pins,pi-package-dismissals}.json`、`plugin-data/` | ui.state | device | device scope（不同设备 UI 状态不互相覆盖） | 不收 `sessiond.sock`/socket | 事件 |
| `wechat-queue` | `~/.pi/wechat/{inbox-queue,pending,pending-reply,sync,heartbeat,sent}` | wechat.queue | device | **默认关闭（opt-in）**；只元数据/队列计数 | 严格排除 `credentials,fresh-login,login,login.fifo,gateway.log` | opt-in |

> Adapter 接口：`listLocal()`（增量：mtime/seq/游标）、`toObjects()`（脱敏+投影）、`apply(objects)`（只作用在明确可写面，其它面只读镜像）；每条 adapter 声明 `canWriteLocal`（大多为 false，默认只**同步可见性**，不自动改本机 DB/锁/邮箱）。

### 4.5 为什么「默认只同步可见性，不自动写回本机运行态」
运行态（DB 租约、session locks、mailbox 投递、auto next）被对端写入会与本地活进程冲突。首版**跨机只读镜像 + 显式 `pi-sync import` 才落本机**；真正双向落盘的仅低风险面：`memory` 补充、`plans/reports/missions` 索引、`notes`/接力类。这条边界写进 selftest 阴性用例。

---

## 5. 增量 / 合并 / 冲突规则

### 5.1 增量与幂等
- 每端维护 `sync/manifest-<deviceId>.json`：`{seq, adapters:{id:{version, cursor}}, blobIndex}`；对象 `rev.seq` 单调递增，`rev.baseRev` 指上一版 `hash`。
- **推送**：只写 `objects/<kind>/<deviceId>/<key>.json`（覆盖写）→ `git add -- 本设备路径` → `pull --rebase --autostash` → push；失败重试 3 次，冲突 abort 返回非 0（沿用 pi-relay 的 publish 纪律）。
- **拉取**：`git pull --ff-only` 只取他人命名空间；应用时按 `hash` 跳过已见对象；**无需解包整库**（增量由 git diff 提供 + manifest seq 核对）。
- **去重**：`key+hash` 相等即 no-op；空对象/0 字节 object 检查保留（历史事故防线）。
- **断点恢复**：每 adapter 有游标（`mtime` 水位 + last `sessionId/seq`）；中断后从 `manifest.cursor` 续扫；大件 blob 用 `(sha256, offset, len)` 分块续传，落 `blobs/.tmp/` 再原子 rename；apply 事务：先写对象再更新 manifest（append-only journal 可重放）。

### 5.2 合并策略（按 kind）
| 策略 | 适用 kind | 规则 |
|---|---|---|
| **Device-scoped（无冲突）** | auto.session、session.history.meta、session.integrity、session.lock、ui.state、wechat.queue | 各自命名空间独立；跨机**不做合并**，只按需只读引用 |
| **LWW（last-writer-wins）** | auto.next、mailbox.presence、handoff.pointer（点字段）、memory.note、plans/reports/missions 条目 | 比较 `(at, deviceId)` 字典序，取最大；同 `at` 用 `deviceId` 稳定 tiebreak；冲突写 `views/…` 并保留双版本于 `objects/` 可回溯 |
| **行级乐观锁（DB）** | taskboard.task | 用行 `version` 做 CAS：只接受 `version == local+1`，否则进 `conflicts`（不静默覆盖）；`idem_key` 做去重；终态（done/cancelled）只接受同 id 终态 |
| **OR-Set / 声明集** | taskboard.lease、handoff links、task_deps | 按 `(id, owner)` 集合增删；租约带 `expiresAt`，过期自动淡出；同任务多设备租约 → 冲突告警（不抢锁） |
| **只增（append-only / 追加）** | mailbox.item（元数据）、session.index（按 (sessionId,date) 追加） | 按 id 幂等；更新以新 rev 追加，不原地改历史 |
| **派生（可重建）** | views/*、POINTER.md、taskboard.pointer、sessions/<date>.md | 不视为权威；冲突以 `objects/` 重算覆盖 |

### 5.3 冲突处理纪律
1. 未知 kind / 未知 schema 主版本 → **拒写并只读归档**，不猜。
2. LWW 冲突 → 两版都留（`objects/`），`views/` 取赢家并写 `conflict` 元数据；`pi-sync status` 列出。
3. DB 行冲突 → 进 `conflicts/<kind>/<key>/`，**不自动合并**，由用户/agent `pi-sync resolve`。
4. 代码/配置冲突仍归 git 规则（不进入 pi-sync 合并）。

---

## 6. 离线 / 断点恢复 / 降级

- **离线为常态**（PC 断电）：pi-sync 只做本地 outbox + 周期尝试；推送失败不阻塞 agent，不划掉本地进度。
- **降级链**：git 远端不可达 → 本地 outbox 累积 + journal 记录；恢复后按 seq 续传。
- **单写者**：`save/publish/pull` 共用 `flock`；同刻只一个写者；冲突按「跳过并说明」。
- **幂等重放**：任意时刻断电可从 `manifest` + `journal` 重放；0 字节 object/半写 blob 被校验剔除并重取。
- **回滚**：tombstone + 保留双版本；`pi-sync reset <kind>` 重算 `views/`；不 force push 数据仓。

---

## 7. 安全边界

### 7.1 凭据：默认拒绝（allowlist-first）
- **绝不入库/不入对象/不入日志**：`~/.pi/agent/auth.json`、`trust.json`、`mcp.json`（含 env/密钥风险，按字段整文件排除）、`~/.pi/wechat/{credentials,fresh-login,login}.json`、`login.fifo`、`~/.config/pi-hub/{token,ops-auth.json,hub.env,admin.json}`、`~/.pi/agent/settings.json` 中 token 字段、`models-store.json` 内 key、`.ssh/*`、`cards` 等。
- **配置只放引用**（`[hub].token_file` / env），`--json`/日志/`doctor` 输出**不打印** token（沿用 pi-relay 现状，并补测试）。
- 对象出口统一过 `redact()`（关键词/模式黑名单 + 字段白名单），任何未知字段默认丢弃；`selftest` 带阴性用例（故意放 token 验证不被采集）。

### 7.2 隐私
- 会话**只投影摘要**（截断 120/200 字符；`first_user` 跳过 `<project_instructions>` 注入文本，沿用现有 `sessionTail` 逻辑）；**不传 jsonl 原文**、不传 `subagent-artifacts`、不传 tool 输出大块。
- `plans/reports/missions` 只 allowlist 指定目录；一次性 `reports/cleanup-*` 默认不收。
- 数据仓应视为**私有**（现有 remote 为私有 GitLab/GitHub）；如需公开镜像建议另建脱敏导出（非本设计范围）。

### 7.3 大件/类型过滤（量化）
- 单对象 `value` ≤ 256 KB（JSON 文本）；超限→截断摘要 + `blobRef` 视情况；单 blob 默认阈值 8 MB（可配 `max_blob_mb`，默认 **0=禁传**）。
- 排除：`*.db`/`*.sqlite`/`*.db-wal`/`*.db-shm`、`*.sock`/`*.fifo`、`node_modules/`、`.git/`、`install/`、`git/`、`_archive/`、二进制/媒体、`subagent-artifacts/`、`*.log`（只留汇总计数）。
- 符号链接默认不跟随（防逃逸到 `$HOME` 外）；路径归一化后校验必须落在白名单源根内（防 `../`）。

---

## 8. 与现有系统关系

| 系统 | 关系 | 边界 |
|---|---|---|
| **git（pi-agent-config 等）** | 上游/互补 | git 管「代码+配置+已入库记忆/技能」；pi-sync 管 §1.2 的「进度/运行态/DB/邮箱/指针/租约」；pi-sync 不覆盖已跟踪文件（`git check-ignore` 判定，避免双写打架） |
| **pi-relay** | 传输/调度底座（复用，非重写） | pi-relay 现有 `save/harvest/take/close/inbox/status/install` + `wip/<host>` 快照 + `status/next/sessions/notes` 数据仓继续用；pi-sync 是**对象模型/适配层/增量合并/多设备命名**的上层；pi-relay 的 `wip` 快照属「代码进度」仍归它；pi-sync 复用其 git 锁/publish/ssh-lane 能力 |
| **pi-hub** | 运行时控制面（只读消费） | pi-hub 保持 `POST /v1/handoff`、live 会话、boot 白名单、devices 身份；pi-sync **不接管**其调度；可从 `/v1/sessions` 读 `live` 状态用于 `session.index` 的 `live` 列；`devices.json` 仅做 `deviceId` 对账来源，不复制私钥 |
| **tablet-sync** | 配置侧对等（不替代） | tablet-sync 是「宿主→平板 一次性配置落位（含 cred 600）」；pi-sync 是**周期性进度对象同步**；两者源根/用途不同，manifest 许可复用其「tier/kind/xform」思想，但禁止复用 cred 通道传凭据 |
| **pi-web / wechat** | 设备本地 UI/队列 | `ui.state`/`wechat.queue` 为 device scope，默认只镜像可见、opt-in；sock/log/凭据排除 |

---

## 9. npm 分发与配置/状态目录分离

### 9.1 包结构（monorepo，参照 pi-hub-suite 形态：零依赖 ESM，`engines node>=22.19`）
| 包 | 职责 | 依赖 | 发布 |
|---|---|---|---|
| `pi-sync-protocol` | 对象信封/schema/校验/规范序列化/主键与命名空间常量/TTL；导出 `.mjs` + JSON schema + fixtures | 无 | npm public（0.x，待定） |
| `pi-sync-core` | 配置/身份/锁/adapter 引擎（list/toObjects/apply）/manifest/增量/合并策略/冲突/视图重建/publish-pull（复用 git 锁纪律）/blob 内容寻址 | protocol | 可 public |
| `pi-sync-adapters-pi` | **pi 存储布局适配层**（§4.4 各 adapter）；只读/受控写 pi 目录；含 pi-relay/pi-hub 只读投影读取 | core | 可 public |
| `pi-sync-cli` | 唯一 bin `pi-sync`：`init/doctor/status/sync/export/import/resolve/prune/selftest/install` | core, adapters | npm public（`bin:{"pi-sync":...}`） |
> 与 pi-relay 关系：可作为独立 monorepo，或先作为 pi-relay monorepo 的新包（`packages/pi-sync-*`）以复用现有 `protocol`/锁/gitops；**建议先独立协议包，实现代码复用 pi-relay-core 的 gitops/publish**。

### 9.2 目录四分离（代码 / 配置 / 数据 / 运行态）
| 类 | 路径（XDG，可配） | 是否入库 | 内容 |
|---|---|---|---|
| 代码 | npm global / `node_modules`（`$(npm root -g)`）+ bin | 否（各自 npm 仓） | 包；不再混入 `~/pi-relay` |
| 配置 | `~/.config/pi-sync/config.toml` + `adapters.tsv` + `device.id` | 否（可选私有 dotfiles） | 设备身份/别名、remote、adapter 开关、阈值 |
| 共享数据仓 | `~/.local/share/pi-sync/repo`（迁移期可指向旧 `~/pi-relay` 数据仓） | **是**（git remote） | `objects/ views/ blobs/ sync/`（及兼容 `status/next/sessions/notes`） |
| 运行态 | `~/.local/state/pi-sync/` | 否 | `journal-<deviceId>.jsonl`、`*.lock`、`conflicts/`、`manifest` 缓存 |
| 缓存 | `~/.cache/pi-sync/` | 否 | 拉取暂存、blob 下载分片、sessions 扫描游标缓存 |

- `init` 生成空配置 + 目录 + `device.id`；`doctor` 打印配置来源优先级与身份归一（`xuqianhui → pc → deviceId`）。
- 老 `~/pi-relay` 仍保留（兼容入口），不删；pi-sync 可只写**新目录**或复用旧数据仓（决策项 §12）。

---

## 10. 验收测试矩阵

| # | 门 | 构造/命令 | 期望 |
|---|---|---|---|
| T1 | 默认拒绝 | 在 `auth.json`、`wechat/credentials.json`、`pi-hub/token`、`mcp.json` 放随机串 → `pi-sync sync --dry-run --all` + `grep -r <串> repo` | 0 命中本机之外的 `objects/blobs`；日志/`--json` 无明文 |
| T2 | 大件过滤 | 造 9MB 文件 + 2MB `.db` + `subagent-artifacts/` → `sync --dry-run` | 全部 `skipped_big`/`skipped_type`，不产 blob；对象只摘要 |
| T3 | 无明文本机字段 | `auto-next`/`mailbox-presence` 样本含 `pid,procStart,token` | 产出对象无这些键；`sessionId` 作 key（非 pid） |
| T4 | 命名空间隔离 | 两个 deviceId 同时写同 kind 同 key | 各自 `objects/<kind>/<id>/` 落盘；`views/` 按 LWW 出赢家且双版可追溯 |
| T5 | 别名归一 | `hostname=xuqianhui`、alias `pc` → `pi-sync doctor --json` | `device.id` 稳定 UUID；写命名空间用 deviceId；历史 `status/xuqianhui.json` 只读回退、不新增 |
| T6 | 增量/幂等 | 连跑两次 `sync`；改一个 `next` 文件再跑 | 第二次 0 新对象；第三次仅 1 对象 + `hash` 去重成立 |
| T7 | 断点恢复 | 在 publish/pull 中途 kill（或截断 blob tmp）→ 重跑 | 无 0 字节 object；续传到完整；manifest seq 连贯 |
| T8 | DB 行合并/冲突 | 两设备把同 task 都改到 version+1；另造合法 +1 | 合法者合并；竞争者进 `conflicts/`，不静默覆盖；终态保护生效 |
| T9 | 租约不跨机生效 | 两设备同 task 各有 lease | `views` 见两声明 + 冲突告警；本机锁不受对端影响 |
| T10 | 只读镜像边界 | 对端 `taskboard.task`/`session.lock` 被拉回 | 本地 `board.db`/lock **未被改**；仅 `views/`/对象可见；`import` 才显式落盘 |
| T11 | 降级不阻塞 | 断网/远端不可达跑 `sync` | exit(降级语义)；outbox/journal 留痕；本地进度不丢；不崩溃 |
| T12 | 单写者 | 并发 `sync`+`publish` | 后到者「另一个正在跑，跳过」，无半写 |
| T13 | 隐私摘要 | 会话含超长 user/assistant + `<project_instructions>` | `session.index` 只截断字段，跳过指令注入文本，不落 jsonl |
| T14 | 无硬编码 | `check:hardcode` 扫包源码 | 0 命中（无 `/home/xuqianhui`、无 IP、无 `git.ustc.edu.cn` 默认） |
| T15 | 分离门 | 跑一次后 `git -C <data-repo> ls-files \| grep -E '\.lock|journal|^state/'` | 0 命中；数据仓只有 `objects/views/...` |
| T16 | 兼容门 | 旧 `~/pi-relay` 数据仓/接口仍可读 | `pi-sync` 不改写旧命名空间；旧 `status/next/sessions/notes` 可投影 |

> 前 6 项（T1–T6）为首版必过；T7–T16 在第二里程碑补全。基线对照沿用 pi-relay `selftest`（现 11/11 测试、旧脚本 35 项）。

---

## 11. 迁移步骤（只读+可逆，不一步替换）

1. **基线（只读）**：记录 `pi-relay selftest` 结果、`git -C ~/.pi/agent status --short`、`du -sh` 快照、`status/{pc,xuqianhui}.json` 对账，存 `/tmp`。
2. **不碰旧写者**：保留现有 `pi-relay-*.timer` 与 `~/pi-relay` 活仓；pi-sync 先**只读/旁路**（dry-run、写新 XDG 目录）。
3. **配置落地**：`pi-sync init` 生成 `~/.config/pi-sync/config.toml` + `device.id`（PC: aliases `["pc","xuqianhui"]`；elden 侧各自生成，`device.id` 不同）；`pi-sync doctor --json` 验身份归一。
4. **adapter 逐步开**：先开低风险只读面（`auto-next`、`session.index`、`handoff.pointer`、`mailbox.presence`）→ 再开 `taskboard`（只读视图）→ 最后 opt-in `wechat.queue`/blobs；每步跑 T 矩阵对应项。
5. **数据仓决策点**：若复用旧 `~/pi-relay` 数据仓，迁移期**双写只允许新实现**（停旧 timer 或在旧单元加 `--no-publish`），避免 0 字节 object/双写；建议首版**新建 `~/.local/share/pi-sync/repo`**（独立 remote），旧数据仓保持只读回退。
6. **命名分裂处理**：`ls-remote` 查 `wip/*` 与 `status/xuqianhui.json` 历史；`pi-sync` 只读合并、写只用 `deviceId`；不删旧文件（tombstone 策略）。
7. **npm 发版**：先 tarball 本地安装 → `which pi-sync` / `--version` / `selftest` → 再议 registry scope/公开面。
8. **回滚**：pi-sync 未动旧仓与旧 timer 时，回滚 = 删 `~/.config/pi-sync` + 停 pi-sync units；旧 `~/pi-relay` 原样（旧数据仓未删）。

---

## 12. 待用户裁定项（本设计不代拍板）

- **D1 数据仓归属**：pi-sync 复用旧 `~/pi-relay` 数据仓（`status/next/sessions/notes` 并存）还是新建独立 `~/.local/share/pi-sync/repo`（推荐独立，双仓通过 remote 协作；避免一个仓既代码又数据又对象）。
- **D2 事实上的首用面**：首版必做哪些 adapter？（建议：`auto-next`、`session.index`、`handoff.pointer`、`mailbox.presence` 只读；taskboard 只读视图；其余 opt-in）。
- **D3 写回策略**：是否允许对端对象**自动落本机**（默认建议**否**，只读镜像 + 显式 `import`；尤其是 DB/锁/邮箱/next）。
- **D4 是否引入 blob 大件通道**：默认 `max_blob_mb=0`（禁传）；如需传报告/会话片段，再定阈值与脱敏。
- **D5 包名/scope/公开面**：`pi-sync-protocol/core/adapters-pi/cli` 独立 monorepo 还是并入 pi-relay monorepo；npm 是否 public（pi-relay 现有 package 为 `private:true`）。
- **D6 多设备范围**：首版继续 2 设备（PC+elden）还是直接按 `deviceId` 支持 N 设备（对象模型已支持；只调度层需扩）。
- **D7 身份来源**：`device.id` 用新 UUID，还是直接复用 pi-hub `devices.json` 既有 id（减少重复身份，但耦合 pi-hub）。

---

## 13. 证据索引（本次只读审计，未读凭据/批量会话正文）

- `~/.pi/agent/.git` 跟踪 260 文件 / `.gitignore` 白名单（仅配置/技能/记忆/扩展/规则）；`git remote -v`（github+ustc）。
- `du -sh`：sessions 4.7G、state 18M（auto 6.7M、taskboard 5.2M、agent-handoff 2.1M、session-spawn 1.6M）、session-history 1.7M、session-integrity 2.8M、session-locks 12K、mailbox 8M、missions 25M、npm 4.9M、plans 3.5M、reports 7.6M、wechat 8.4M、pi-web 20K+。
- 仅取 schema/键名：`state/auto/next/*.json`、`state/auto/session-*.json`、`state/auto/waiting/*.json`、`state/agent-handoff/last-handoff.json`、`agent-handoff.json`、`taskboard/board.db`（SQLite schema：tasks/task_deps/leases）、`session-history/*/meta.json`、`session-integrity/owners/*.json`、`session-locks/*/owner.json`、`mailbox/presence/*.json`、`mailbox/state/delivered-ids.json`、`pi-hub/devices.json`（device keys）、`pi-hub/handoffs.json`（links keys）、`pi-hub/settings.json`、`pi-web/session-pins.json`、`tablet-sync/manifest.tsv`。
- `~/pi-relay`：`DESIGN.md`、`README.md`、`bin/pi-relay`（`save/harvest/take/close/inbox/status/install`）、`PROPOSAL-shared-data.md`；重构工作树 `DESIGN.md`/`MIGRATION.md`/`packages/*` 与 `pi-relay-refactor-draft.md`。
