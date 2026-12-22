# pi-relay 对象同步层 v1 — 独立复核报告 第三轮（REVIEW-v3）

- 复核对象：`/home/xuqianhui/worktrees/agent-extras/pi-relay`，分支 `agent-extras-p2/pi-relay`，HEAD `6c376eb`（`fix(relay): 分离旧 relay 数据仓与新对象仓，init deviceId 路径校验`，parent `366519d`）
- 复核方式：只读检查 + 独立临时夹具复跑（夹具全部在 `/tmp/rv3/**`；**未修改源码、未 commit/push、未联网、未触碰 `~/pi-relay` 活仓与真实 `~/.pi/agent` 凭据**；worktree `git status --short` 复核后仍为干净，仅本报告文件为新增未跟踪件）
- 上轮基线：`.pi/plans/pi-relay-sync-v1/evidence/REVIEW-v2.md`（BLOCK，2×P1 + 6×P2）
- **总体结论：PASS — 上轮 2 个 P1（P1-A init deviceId 路径穿越、P1-B 旧 relay 数据面丢失）全部实测真修复；本轮新增 2 个中等问题（P2，非阻断）与 6 个低优先/既有遗留；建议合并（OK with notes）。**
- 关键数字：`npm test` **59/59 pass**；`selftest` **15/15**；`selftest --json` 单 JSON 可 parse；`gate.sh` **pass=5 fail=0 skip=0**；`gateplan check` **FAIL=0 WARN=0 OK=1**；`check:hardcode` **58 files / 0 hit**；`npm pack --workspaces --offline` **4 tarball / 50 文件**（core 30 / adapters 12 / cli 4 / protocol 4），core 含 5 个 `sync/*.mjs`、0 个 `test/`；残留缺陷 **0×P0 + 0×P1 + 2×P2(中) + 6×P2(低)**。

---

## 1. P1-A 复验：`init` 的 device.id 路径穿越 → **已修复（PASS）**

| 场景 | 命令（worktree 根，隔离 HOME） | 实测 |
|---|---|---|
| 环境变量穿越 | `HOME=/tmp/rv3/A/home PI_DEVICE_ID='../../../../pwn3' node packages/pi-relay-cli/bin/pi-relay.mjs init --json` | **rc=2**；stdout **0 字节**（无 JSON 半成品）；stderr `init 失败：device.id 非法："../../../../pwn3"（仅允许字母数字开头，含 . _ -，长度 1-128，且非 . / ..）` |
| 是否写文件 | `find /tmp/rv3/A -name '*pwn3*'` / `find /tmp -maxdepth 4 -name '*pwn3*'` | **0 命中 / 0 命中**（上轮为 `/tmp/rv2/H1c/.local/share/pi-relay/pwn3.json` 写出） |
| 是否落配置 | `test -f /tmp/rv3/A/home/.config/pi-relay/config.toml` | **不存在**（上轮会写 `[device].id = "../../../../pwn3"` 并把问题推迟到 sync） |
| 已有 config 非法 id | config `[device]\nid = "../pwn4"` → `HOME=/tmp/rv3/A2/home init --json` | **rc=2**，同错误文本；`find /tmp/rv3 -name '*pwn4*'` **0 命中** |
| 非法 id + `--force` | 同上 `init --force --json` | **rc=2**，`pwn4` 文件 0 命中，config 原文未改（仅 `[device] id = "../pwn4"`） |
| 非法 id + `--dry-run` | `PI_DEVICE_ID='..' init --dry-run --json` | **rc=2**（校验在 dry-run 分支之前） |
| 合法 UUID 基线 | 空 HOME `init --json` | rc=0，`ba97b939-… epoch=1 data_dir=data_repo_dir=…/.local/share/pi-relay/repo` |

代码侧确认（`git show 6c376eb -- packages/pi-relay-core/commands/init.mjs`）：
- `init.mjs:143-149`：`existingConfigId → cfgCtx.config.device?.id → cfgCtx.deviceId → randomUUID()` 之后**立即** `assertSafeDeviceId(deviceId)`；
- `init.mjs:150`（`existingEpoch`）与 `init.mjs:155`（`epochFile = epochPath(...)`）都在校验**之后**，且 `existingEpoch`/`epochFile` 改用 `sync/store.mjs:207` 的 `epochPath()`（内部再走 `assertSafeId`）；
- 配置里的非法 `device.id` 走 `existingConfigId`（`init.mjs:143`）同样命中 `assertSafeDeviceId` → 被拒。

---

## 2. P1-B 复验：旧 relay 数据面丢失 → **已修复（PASS）**

夹具 `/tmp/rv3/B/home/pi-relay`（`git init -b main` 已 commit）：`status/{pc,xuqianhui}.json`、`next/pc/a.json`、`sessions/pc/s.jsonl`、`notes/pc-2026-01-01.md`、`relay.tsv`、`lanes.tsv`；另有 `~/.pi/agent/state/auto/next/bd3390e5.json`。

### 2.1 init 两次：配置分离 + 幂等 + 旧仓零改动

| 检查 | 命令 | 实测 |
|---|---|---|
| init 前 | `status --json --host xuqianhui` | `data_dir=…/B/home/pi-relay`，`sync_data_dir=…/.local/share/pi-relay/repo`，`local_state.host=xuqianhui` |
| init #1 | `HOME=/tmp/rv3/B/home init --json` | rc=0；`device_id=a3487fd6-…`，`epoch=1`，`data_dir=…/.local/share/pi-relay/repo`（XDG），`data_repo_dir=…/B/home/pi-relay`（legacy），`data_repo_legacy=true`，`created={config:true,data:true}`；stderr 提示「旧共享面数据仓保持 …（只读回退，旧命令 save/close/inbox/status 仍用）；对象同步仓用新目录 …」 |
| config 双键 | `grep -n repo_dir config.toml` | `15: repo_dir = "/tmp/rv3/B/home/pi-relay"`（`[data]`，legacy）与 `47: repo_dir = "/tmp/rv3/B/home/.local/share/pi-relay/repo"`（`[sync]`，XDG）；`59: repo_dir = "~/pi-relay"`（`[legacy]`） |
| init #2 幂等 | 再跑 `init --json` | rc=0；`device_id` 相同（`a3487fd6-…`）、`epoch=1`、`created={config:false,data:false}`、`data_dir`/`data_repo_dir` 同上 |
| 旧仓干净 | `git -C …/pi-relay status --porcelain` | 空；`git log` 仍只有 `070f936 legacy init` |
| 旧仓无 sync/ | `git -C …/pi-relay ls-files \| grep -c '^sync/'`；`find …/pi-relay` | **0**；文件清单仅 `lanes.tsv next/pc notes/pc-2026-01-01.md relay.tsv sessions/pc status/{pc,xuqianhui}.json`（**无 sync/ 无 objects/**） |
| 新仓 | `find …/.local/share/pi-relay/repo`；`git symbolic-ref --short HEAD` | `.git` + `sync/epoch-a3487fd6-….json`；分支 **`sync/v1`** |

### 2.2 init 后旧写/新写边界

| 检查 | 命令 | 实测 |
|---|---|---|
| status 仍读旧仓（P1-B 核心） | 同 §2.1 status 命令（init 后） | `data_dir=…/B/home/pi-relay`，**`local_state` 非 null**：`host=xuqianhui`、`repos=[{name:r1,branch:main,dirty:0}]`；另 `sync_data_dir=XDG`、`manifest={seq:0,epoch:1}`（上轮 init 后为 `local_state:null`） |
| sync 写 XDG 不写旧仓 | `sync --no-net --json` | rc=0，`{ok:true,written:1,views:1}`；新仓出现 `objects/auto.next/a3487fd6-…/bd3390e5.json`、`sync/manifest-a3487fd6-….json`、`views/auto.next/bd3390e5.json`；旧仓 `git status --porcelain` **空**、`ls-files sync/` **0**、`find` 清单与 init 后完全一致 |
| inbox 读旧 notes | `inbox --json --host xuqianhui --peer pc` | rc=0；`notes:["pc-2026-01-01.md"]`，`state` 来自旧 `status/pc.json`，摘要正文含 `legacy note` |
| save --dry-run 仍指旧仓 | `save --repo /tmp/rv3/B/workrepo --dry-run --json` | rc=0（`repos[0].name=workrepo`，无 `--data-dir` 覆写）；旧仓 `status --porcelain` 仍空 |
| export 默认源=XDG | `export --json` / `export --out /tmp/rv3/B/outdir --json` | rc=0，读到 `objects` 1 条（`auto.next/bd3390e5`，`deviceId=a3487fd6-…`，即 XDG 新仓对象）；`outdir` 落 `objects/auto.next/a3487fd6-…/bd3390e5.json` |
| resolve 默认源=XDG | `resolve --kind auto.next --key nope --pick a3487fd6-… --json` | `{ok:false,error:"未找到对象：auto.next/nope"}`（在对象仓里找，符合预期） |
| 拒写旧仓（3 条路径） | `sync --data-dir <旧仓> --no-net --json`；`sync --sync-data-dir <旧仓> …`；`PI_SYNC_DATA_DIR=<旧仓> sync …` | 三者均 **rc=2**，stdout **0 字节**，stderr `sync 失败：数据仓指向旧只读回退目录（…/pi-relay）：sync 不写旧仓，请先运行 pi-relay init 生成新数据仓`；旧仓状态/文件不变 |
| 拒写旧仓（config 显式） | config `[sync].repo_dir = <home3>/pi-relay`（= `[legacy].repo_dir` 默认值）→ `sync --no-net --json` | **rc=2**，同错误文本 |
| 兼容规则②（只写 `[data].repo_dir` 的旧配置） | `/tmp/rv3/C`：config 只有 `[data] repo_dir = /tmp/rv3/C/customrepo` | `status --json` → `data_dir=sync_data_dir=/tmp/rv3/C/customrepo`；`sync --no-net --json` → rc=0 `{written:1,views:1}`，`objects/ sync/ views/` 全落 `customrepo`（未误落 XDG） |
| sync-merge 旧配置风格测试 | `npm test`（`sync-merge.test.mjs` 的 `writeConfig` 只写 `[data].repo_dir`，无 `[sync]`） | 全部绿（见 §4，59/59） |

代码侧确认：`config.mjs:305-330`（`sync.repo_dir` 默认推导：显式 > 显式 `data.repo_dir` > XDG；`legacy`/`default` 源不回灌）；`config.mjs:446-447`（`paths.syncDataDir`）；`engine.mjs:283`；`status.mjs:64-72,109`；`export.mjs:34`；`import.mjs:39`；`resolve.mjs:42`；`doctor.mjs:47,63,66`。

---

## 3. 全门禁实测

| 命令（worktree 根） | 关键输出 | 结论 |
|---|---|---|
| `timeout -k 10 180 npm test` | `ℹ tests 59 / pass 59 / fail 0 / skipped 0`，`duration_ms 1343.56`，RC=0 | **PASS**（上轮 57 → 59，新增 2 条：`P2-B doctor 对非法 device.id…`、`P1-A init 拒绝非法 device.id`；`P1-1` 用例已改写为「双 repo_dir + status 可读旧仓」断言） |
| `node packages/pi-relay-cli/bin/pi-relay.mjs selftest` | `selftest: 15/15 passed`，RC=0 | **PASS** |
| `HOME=/tmp/rv3/sjson-home … selftest --json` | RC=0；`JSON.parse` 成功：`ok=true total=15 failed=0 results=15`；`grep -c WOULD-APPLY` = **0**；stderr **0 字节** | **PASS** |
| `bash .pi/plans/pi-relay-sync-v1/gate.sh` | `PASS E1/A1/B1/C1/D1`，`SUMMARY pass=5 fail=0 skip=0`，RC=0 | **PASS** |
| `gateplan check .pi/plans/pi-relay-sync-v1` | `SUMMARY FAIL=0 WARN=0 LEGACY=0 OK=1 SKIP=0`，RC=0 | **PASS** |
| `npm run check:hardcode` | `hardcode scan: OK (58 files, 0 hit)`，RC=0 | **PASS** |
| `npm pack --workspaces --pack-destination /tmp/rv3/pack --offline` | 4 tgz：core 30 / adapters 12 / cli 4 / protocol 4 = **50 文件**；core 内 `sync/{engine,manifest,merge,store,views}.mjs` **5/5**；`^package/test/` **0** | **PASS** |
| 解包冒烟（`/tmp/rv3/unpack/node_modules/*`） | `--help` 打印 usage（含 `--sync-data-dir` 与「对象同步选项」；**rc=2** 见 R6）；`selftest` → `15/15 passed` rc=0 | **PASS** |

---

## 4. `6c376eb` diff 抽查（回归/新洞）

改动 13 文件（+337/−35），其中 1 个是上轮报告入库（`.pi/.../REVIEW-v2.md`）。逐项核对：

- **`config.mjs` 优先级矩阵**（实测 `/tmp/rv3/prec.mjs`，`loadConfig` 直调）：

| 场景 | data.repo_dir | sync.repo_dir | sources |
|---|---|---|---|
| 无配置 + `PI_SYNC_DATA_DIR` | XDG | env 值 | default/env |
| 无配置 + `PI_RELAY_DATA_DIR` | env 值 | env 值（跟随） | env/env |
| 无配置 + `--data-dir X` | X | X | cli/cli |
| 无配置 + `--sync-data-dir Y` | XDG | Y | default/cli |
| env `PI_SYNC_DATA_DIR` + CLI `--data-dir` | CLI | **CLI**（CLI 最高） | cli/cli |
| 文件仅 `[data].repo_dir=A` | A | A（兼容规则②） | config/config |
| 文件 `[data]=A` + `[sync]=B` | A | B | config/config |
| 文件 `[data]=A` + env `PI_SYNC_DATA_DIR` | A | env | config/env |
| 文件 `[sync]=B` + env `PI_RELAY_DATA_DIR` | env | B | env/config |
| 文件仅 `[data] = "~/pi-relay"` | H/pi-relay | H/pi-relay（→ sync 拒绝，见 R1） | config/config |
| 文件 `[data]=A` + CLI `--sync-data-dir` | A | CLI | config/cli |
| 相对/tilde 路径（`~/myrelay`、`./rel`） | 与 sync 一致展开（`configDir` 基） | 同左 | config/config |

  结论：优先级链「CLI > env > file > 默认/兼容②」自洽；`--data-dir` 仍同时代表旧通用数据仓与（未显式给 `--sync-data-dir` 时的）sync 对象仓，与 d8b5960 行为兼容；`--sync-data-dir` 已进 `parseArgv.takesValue`（`bin/pi-relay.mjs:75`）并经实测生效。
- **`init.mjs` 双 repo_dir**：`[data].repo_dir` = 旧共享面（legacy 或已配置 data 仓），`[sync].repo_dir` = 新对象仓；`writeToLegacy` 恒为 false（`newDataDir` 若等于 legacy 则改用 `defaultDataDir`）；`out.data_repo_dir` 新增字段；`existingEpoch`/`epochFile` 走 `epochPath`。
- **`status/doctor/export/import/resolve/sync` 全部改用 `syncDataDir`**：已逐文件核对（§2 表 + 代码行号）；`grep` 全仓确认 `/paths.dataDir/` 的其余引用（`publish.mjs:92,142`、`gitops.mjs:245,255`、`shared-data.mjs:191,194`、`inbox/close/harvest/take`、`status.mjs:108,119`）都是**旧共享面/发布面**语义，保持旧仓是正确选择。`status.mjs:119` 的 `data_repo_empty_objects` 扫旧仓 `.git/objects`（与 `publish.mjs` 用 `dataDir` 同源），语义一致，不列为缺陷。
- **`doctor` device.id 校验**：`isSafeId`（`util.mjs:98-105`，`^[A-Za-z0-9][A-Za-z0-9._-]*$`、len 1-128、非 `.`/`..`）；实测 UUID（`ba97b939-…`、`a3487fd6-…`、`22222222-…`）3 例均 `device_id_set.ok=true`，`"../bad id"` → `ok=false` 且顶层 `ok:false`；新增 `sync_data_dir_exists` 与 `state_dir_separate` 双比较（`doctor.mjs:63-68`），fixture B 全 10 项 PASS。
- **旧测试语义保持**：`git diff --name-status 366519d 6c376eb` 仅改 `hardening.test.mjs`（P1-1 用例改为双 repo_dir 断言 + 新增 P2-B/P1-A 两条）与 `object-schema.test.mjs:200`（`PI_SYNC_DATA_DIR` 断言随 `LEGACY_ENV_MAP` 变更 `data.repo_dir → sync.repo_dir`）。其余测试（`locks-init`/`protocol-config`/`status-inbox`/`cli-contract`/`sync-merge`/`adapters`）**未改**且全绿。
- **`protocol/index.mjs`**：`DEFAULTS.sync.repo_dir=''`、`SECTION_KEYS.sync` 加 `repo_dir`、`validateConfig` 加 string 断言——避免写键 WARN 与类型漏检。

---

## 5. 本轮残留缺陷清单（0 阻断，2 中 + 6 低）

### R1（P2 / 中）旧的「`[data].repo_dir = 旧共享仓`」配置，`init`（不带 `--force`）不会把 `[sync].repo_dir` 落盘，`sync` 仍 rc=2 且错误信息误导
- 位置：`packages/pi-relay-core/commands/init.mjs:132-140,196-199`（`configExists` 时 `files` 不重写，`[sync].repo_dir` 无法补写，但 stderr 仍打印「对象同步仓用新目录 …」）；`packages/pi-relay-core/sync/engine.mjs:286`（「请先运行 pi-relay init 生成新数据仓」）。
- 证据（`/tmp/rv3/B/home5`：config 仅 `[data] repo_dir = <legacy>` + `[device].id`）：
  - `sync --no-net --json` → rc=2（拒绝写旧仓，正确）；
  - `init --json` → rc=0，stderr 声称「对象同步仓用新目录 `…/.local/share/pi-relay/repo`」，但 `grep repo_dir config.toml` 只有 1 行（`[data]`），**无 `[sync].repo_dir`**；
  - 再跑 `sync --no-net --json` → **仍 rc=2**，且提示「请先运行 pi-relay init 生成新数据仓」（init 已跑过，提示失效）；
  - `init --force --json` → config 出现两行（`[data]`=legacy、`[sync]`=XDG）→ `sync` rc=0（补救有效）。
- 触发面：任何在上一个 commit（`d8b5960`/`366519d`）跑过 `init` 且当时存在旧布局的机器，其配置正是「`[data].repo_dir = 旧仓`、无 `[sync]`」。
- 最小修复（任选其一，约 3–5 行）：
  1. `init.mjs` 在 `configExists && !args.force` 分支追加一条 warn：「配置已存在且 `[sync].repo_dir` 未分离，请跑 `pi-relay init --force`」，并在 `out` 里加 `needs_force:true`；
  2. 或 `engine.mjs:286` 的错误文本按 `configExists` 补一句「（配置已存在时请用 `pi-relay init --force`）」。

### R2（P2 / 中）`doctor` 对非法 `device.id` 的建议命令 `init --force` 自身失败（死路）
- 位置：`packages/pi-relay-core/commands/doctor.mjs:60`（「…请跑 `pi-relay init --force` 重新生成」）↔ `packages/pi-relay-core/commands/init.mjs:143-149`（`existingConfigId` 取自 config 原文，`--force` 也先撞 `assertSafeDeviceId`）。
- 证据（`/tmp/rv3/A2`，config `[device]\nid = "../pwn4"`）：`init --force --json` → **rc=2** `init 失败：device.id 非法："../pwn4"…`，config 原样保留 → 用户按 doctor 提示操作仍然卡住。
- 最小修复（2 行）：`init.mjs:145` 只接受「安全的」既有 id：`const existingConfigId = isSafeId(rawExistingId) ? rawExistingId : '';`（`args.force` 时即可生成新 UUID；非 force 情况仍由后续 `assertSafeDeviceId` 或新增校验拒绝），或把 doctor 提示改成「请手改 `[device].id` 或 `pi-relay init --force --device-id <uuid>`」。

### R3（P2 / 低）epoch 文件两套 schema 未统一（上轮 P2-C 仍在）
- `commands/init.mjs:225` 写 `{version:1, deviceId, epoch, at}`；`sync/engine.mjs:413-418` 写 `{schema:'pi-relay/sync-epoch/v1', deviceId, epoch, updatedAt}`。实测初始化后的 epoch 文件是前者（`/tmp/rv3/B/home/.local/share/pi-relay/repo/sync/epoch-a3487fd6-….json`）。`readEpoch` 都认 `epoch`，无功能错，仅一致性问题。

### R4（P2 / 低）冲突再分歧的「历史 picked」仍只维持一轮（上轮 P2-A，本轮未动）
- 位置：`packages/pi-relay-core/sync/views.mjs:55-62`。
- 证据（重跑 `/tmp/rv2/reconflict.mjs`，本轮 HEAD）：`run2 resolved=false picked=ad52b8c9` → `run3 picked=undefined`（`run4` 稳定）。
- 最小修复（1 行）：把 `nextMeta` 逻辑上移到两条分支之前，`const base = prev && prev.picked ? { ...conflict, picked: prev.picked } : conflict;`。

### R5（P2 / 低）文档未跟上双 repo_dir 拆分
- `docs/implementation-plan.md:129-143` 的配置示例仍写 `[data].repo_dir = "~/.local/share/pi-relay/repo"` 且**没有** `[sync].repo_dir`；`docs/implementation-plan.md:153` 仍说 `PI_SYNC_DATA_DIR`（=现有 `PI_RELAY_DATA_DIR` 兜底），实现已改为 `sync.repo_dir` 专属；通用选项表未列 `--sync-data-dir`。
- 最小修复：更新示例块与 153 行说明，补 `--sync-data-dir`。

### R6（P2 / 低早存）`pi-relay --help`（无子命令）返回 rc=2
- `packages/pi-relay-cli/bin/pi-relay.mjs:139`：`if (!command || args.help) { say(usage()); return command ? 0 : 2; }`；解包冒烟同样 `help_rc=2`。非本次 diff 引入。

### R7（P2 / 低）新选项/新字段无单测
- `grep -rn "sync-data-dir|syncDataDir|sync_data_dir" packages/pi-relay-core/test/*.mjs` → **0 命中**。即 `--sync-data-dir` CLI 覆盖、`status.sync_data_dir` / `doctor.paths.sync_data_dir` 输出字段、以及 R1 场景均无回归测试（兼容规则②与 `[data]+[sync]` 由 `sync-merge` 与改写后的 `hardening` P1-1 间接覆盖）。建议在 `hardening.test.mjs` 补 1 条 `--sync-data-dir` 断言与 1 条 R1 场景断言。

### R8（P2 / 低早存，上轮 P2-F 集合，本轮未动）
- 多 remote（`[data] remotes`/`remote_candidates`）未实现（`protocol/index.mjs:105` SECTION_KEYS 不含，写了会 WARN）；stale views 不清理；`pushWithRetries` 非 retryable 仍重试；usage 列 `--all` 但 sync 未用；`import` 的 `would_apply` 重复项；`shared-data.mjs:42-43` 的 `writeNextFiles` 仍用裸 `host` 拼路径（未过 `isSafeId`，与 `locks.mjs:61` 不一致）。

---

## 6. 是否建议合并

**OK with notes（建议合并）**。

- 上轮 2 个 P1：**全部实测真修复**，且各自补了自动化断言（`hardening.test.mjs` P1-A / P2-B、改写后的 P1-1 双 repo_dir + `status` 可读旧仓）。
- diff 抽查未发现回归：优先级矩阵自洽（12 组实测）、`--data-dir` 旧语义保留、旧共享面与新对象仓在所有读写点边界清晰（`/paths.dataDir/` 剩余引用均为旧面/发布面）、`doctor` 不误杀 UUID、旧测试集语义未削弱。
- 建议**本次合并**，并把 R1/R2 作为紧随的小补丁（各 2–5 行；R1 影响从上一 commit 升级上来的真实机器，R2 是提示与实现的矛盾），R3–R8 排到里程碑 2 前处理，其中优先 R4（1 行）与 R5（文档）。

给 supervisor 的复跑命令（均在 worktree 根）：
```
timeout -k 10 180 npm test
node packages/pi-relay-cli/bin/pi-relay.mjs selftest
bash .pi/plans/pi-relay-sync-v1/gate.sh
gateplan check .pi/plans/pi-relay-sync-v1
npm run check:hardcode
npm pack --workspaces --offline
```

---

## 附录：本轮夹具与复现脚本（均在 /tmp/rv3，可销毁重跑）

| 路径 | 内容 |
|---|---|
| `/tmp/rv3/A`、`/tmp/rv3/A2`、`/tmp/rv3/A3`、`/tmp/rv3/A4` | P1-A：env 穿越 / config 非法 id（含 `--force`）/ dry-run / 合法 UUID 基线 |
| `/tmp/rv3/mkfixture.mjs`、`/tmp/rv3/B` | P1-B 旧布局夹具（status/next/sessions/notes/relay.tsv/lanes.tsv + git main）与 init×2、status、sync、出仓检查 |
| `/tmp/rv3/B/home5` | R1：仅 `[data].repo_dir=legacy` 的旧配置（init 无 force / force 对照） |
| `/tmp/rv3/B/home3` | `[sync].repo_dir = legacy` → rc=2 |
| `/tmp/rv3/C` | 兼容规则②（仅 `[data].repo_dir`）夹具 |
| `/tmp/rv3/prec.mjs`、`/tmp/rv3/prec`、`/tmp/rv3/prec2` | `config.mjs` 优先级矩阵（12 组）与 tilde/相对路径展开 |
| `/tmp/rv3/pack`、`/tmp/rv3/unpack` | `npm pack` 产物与解包冒烟 |
| `/tmp/rv3/selftest.json`、`/tmp/rv3/sjson-home` | `selftest --json` 单 JSON 验证 |
| `/tmp/rv2/reconflict.mjs` | R4（P2-A）冲突再分歧 4 轮复现（复用上轮脚本） |

未使用、未触碰：`~/pi-relay` 活仓、`~/.pi/agent` 真实目录、任何真实凭据；worktree 源码未改（`git status --short` 仅本报告文件）。
