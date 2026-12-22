# pi-relay 对象同步层 v1 — 独立复核报告 第二轮（REVIEW-v2）

- 复核对象：`/home/xuqianhui/worktrees/agent-extras/pi-relay`，分支 `agent-extras-p2/pi-relay`，HEAD `366519d`（`fix(relay): 修复复核阻断项…`，parent `d8b5960`）
- 复核方式：只读检查 + 独立临时夹具复跑（全部夹具在 `/tmp/rv2/**`，**未修改源码、未 commit/push、未联网、未触碰 `~/pi-relay` 活仓与真实 `~/.pi/agent`、未读真实凭据**）
- 上轮基线：`.pi/plans/pi-relay-sync-v1/evidence/REVIEW.md`（FAIL，P0-1 + P1-1..P1-4）
- **总体结论：上轮 5 个阻断项全部真修复（逐条夹具复现通过）；但本轮发现 2 个新 P1（一个是 P1-3 修复未覆盖 `init` 的同族残留，一个是 P1-1 修复引入的老命令回归）→ 仍 BLOCK，不建议现在合并。**
- 关键数字：`npm test` **57/57 pass**；`selftest` **15/15**；`gate.sh` **pass=5 fail=0 skip=0**；`gateplan check` **FAIL=0 WARN=0 OK=1**；`check:hardcode` **58 files / 0 hit**；`npm pack --workspaces --offline` **4 个 tarball（core 30 / adapters 12 / cli 4 / protocol 4 = 50 文件）**，core 内含全部 5 个 `sync/*.mjs`、**0 个 `test/` 文件**；残留缺陷 **2×P1 + 6×P2**。

---

## 1. 上轮阻断项逐条复验（全部用独立夹具/命令复现）

### P0-1 npm 打包漏 `sync/` → **已修复（PASS）**

| 步骤 | 命令 | 实测 |
|---|---|---|
| 打包 | `npm pack --workspaces --pack-destination /tmp/rv2/pack --offline` | RC=0，4 个 tgz：`core 57.2 kB / 30 files`、`adapters 12.5 kB / 12`、`cli 4.1 kB / 4`、`protocol 7.3 kB / 4` |
| 清单 | `tar tzf pi-relay-core-0.2.0.tgz \| grep 'sync/'` | `package/sync/{engine,manifest,merge,store,views}.mjs` **5/5 命中** |
| 不含 test/ | `tar tzf … \| grep -E '^package/test/'` | 无命中（`GREP_RC=1`）；core 30 文件 = 13 个 `commands/` + 5 个 `sync/` + 11 个顶 `*.mjs` + `package.json`（无 `.pi/`、`scripts/`、`test/`） |
| 解包冒烟 | 4 个 tgz 解到 `/tmp/rv2/unpack/node_modules/*` 后 `node node_modules/pi-relay-cli/bin/pi-relay.mjs --help` | 正常打印 usage，含 `sync/export/import/resolve` 与「对象同步选项」段 |
| 解包 selftest | `node node_modules/pi-relay-cli/bin/pi-relay.mjs selftest` | **`selftest: 15/15 passed`**（含 4 个新用例） |

备注（P2，既有行为非本次引入）：`pi-relay --help`（无子命令）返回 **rc=2**（`packages/pi-relay-cli/bin/pi-relay.mjs:139`：`return command ? 0 : 2`）。上轮仅核对了「能跑」，此处记录实际退出码。

### P1-1 旧 `~/pi-relay` 被当数据仓写入 → **已修复（PASS）**

夹具 `/tmp/rv2/H3/home/pi-relay`（git 仓 main，含 `status/{pc,xuqianhui}.json`、`next/pc/a.json`、`sessions/pc/s.jsonl`、`notes/pc-2026-01-01.md`、`relay.tsv`、`lanes.tsv`）+ `~/.pi/agent/state/auto/next/bd3390e5.json`。

| 检查 | 命令 | 实测 |
|---|---|---|
| 回退语义保留 | init 前 `status --json` | `data_dir=/tmp/rv2/H3/home/pi-relay`（legacy 回退仍生效） |
| init #1 | `HOME=… init --json` | RC=0；`data_dir=/tmp/rv2/H3/home/.local/share/pi-relay/repo`（**XDG 新仓，≠ 旧仓**）；`data_repo_legacy:true`；`legacy_dir=/tmp/rv2/H3/home/pi-relay`；stderr 有 warn「数据仓默认指向旧布局目录（只读回退）…」 |
| 配置落盘 | `grep repo_dir ~/.config/pi-relay/config.toml` | 第 15 行 `repo_dir = "…/.local/share/pi-relay/repo"`；第 58 行 `[legacy] repo_dir = "~/pi-relay"`（**未写旧仓路径**） |
| init #2 幂等 | 再次 `init --json` | `device_id` 相同（`07189c6a-…`）、`epoch=1`、`created:{config:false,data:false}` |
| 旧仓未被写 | `git -C <旧仓> status --short` | 空（干净）；`git ls-files \| grep '^sync/'` → 无命中；`ls <旧仓>/sync` → 不存在；`git log` 仍只有 `legacy init` |
| 直接拿旧仓当 `--data-dir` | `sync --data-dir <旧仓> --no-net --json` | **RC=2**，stderr `sync 失败：数据仓指向旧只读回退目录（…/pi-relay）：sync 不写旧仓，请先运行 pi-relay init 生成新数据仓`；输出为空（无 JSON 半成品）；旧仓 `status --short` 仍干净、文件清单 md5 未变（`b6515628751fa5d6c6986f957c2aa40e`） |
| 未 init 直接用旧布局 | 无配置 HOME（`/tmp/rv2/H3b`，仅有旧仓）`sync --no-net --json` | **RC=2** 同样拒绝；旧仓文件零新增 |
| 不误杀正常仓 | `sync --data-dir /tmp/rv2/customrepo --no-net --json` | **RC=0**，`written=1 views=1`，落 `objects/ views/ sync/` |

代码侧确认：`sync/engine.mjs:283-288`（`path.resolve(repoRoot)===path.resolve(legacyDir)` → `EXIT.USAGE`）；`config.mjs:447` 新增 `paths.legacyDir`；`commands/init.mjs:130-136`（`newDataDir` 用 `paths.defaultDataDir`）。
**但该修复引入一处回归 → 见 §2 P1-B。**

### P1-2 `selftest --json` stdout 污染 → **已修复（PASS）**

```
$ HOME=/tmp/rv2/H1 node packages/pi-relay-cli/bin/pi-relay.mjs selftest --json > /tmp/rv2/selftest.json
RC=0
$ grep -c 'WOULD-APPLY' /tmp/rv2/selftest.json   → 0
$ JSON.parse(...) → ok=true total=15 failed=0 results=15 项
stderr: 空
```
stdout 是单个可解析 JSON（首行 `{`，`"ok": true`），`WOULD-APPLY` 0 命中。解包后的 tarball 同样 15/15。

### P1-3 `PI_DEVICE_ID='../../../../pwn'` 路径穿越 → **主体已修复（sync 侧 PASS），但 `init` 仍可穿越（见 §2 P1-A）**

| 场景 | 命令 | 实测 |
|---|---|---|
| sync | `PI_DEVICE_ID='../../../../pwn' sync --no-net --json` | **RC=2**，stderr `sync 失败：device.id 非法："../../../../pwn"（仅允许字母数字开头，含 . _ -，长度 1-128，且非 . / ..）`；stdout 空；`find /tmp/rv2 -name '*pwn*'` → 0 命中（无仓外/仓内文件生成） |
| store/engine/locks 覆盖 | 代码 + 夹具 | `util.mjs:95-118` 新增 `isSafeId/assertSafeId/assertSafeDeviceId`；`store.mjs:29,58,203,208`（`objectDir/writeObjects/manifestPath/epochPath`）、`engine.mjs:282`、`locks.mjs:61`（journal host）均调用；实测 `objectPath/manifestPath/epochPath` 对 `'../../pwn'` 抛 `exitCode=2`（`hardening.test.mjs:165-171` 亦断言） |
| 合法命名不受影响 | `isSafeId()` 直接采样 | UUID `af9e0ccb-…`=true、`dev-a`=true、`pc`/`xuqianhui`=true、`host.example.com`=true、`DEV_A`=true；`''`/`.`/`..`/`../x`/`a/b`/`a\b`/`-leading`/`_x`/`device:1`/`user@host`/>128 字符=false |
| **`init` 未覆盖** | `PI_DEVICE_ID='../../../../pwn3' init --json` | **RC=0**，`device_id="../../../../pwn3"`，且生成 **`/tmp/rv2/H1c/.local/share/pi-relay/pwn3.json`**（数据仓是 `…/pi-relay/repo`，文件落到**仓外上一级**）。内容 `{"version":1,"deviceId":"../../../../pwn3","epoch":1,"at":"…"}` |

### P1-4 `export --out` 借远端 `namespace.deviceId` 写出 outdir → **已修复（PASS）**

夹具 `/tmp/rv2/H4/repo`：1 个合法对象（`dev-a/good`）+ 3 个恶意对象，`namespace.deviceId` 分别 `../../../../pwned-export`、`../../escaped-dir`、`..`（均通过 `validateObject`）。

```
$ export --from /tmp/rv2/H4/repo --out /tmp/rv2/H4/out --json   → RC=0
payload: ok=true  written=1  objects=4
skipped: {"empty":0,"invalid":3,"files":[
  "auto.next/k1: unsafe export path component",
  "auto.next/k2: unsafe export path component",
  "auto.next/k3: unsafe export path component"]}
outdir: 只有 out/objects/auto.next/dev-a/good.json
find /tmp/rv2 -name 'pwned-export*' -o -name 'escaped-dir' → 0 命中
```
代码：`commands/export.mjs:45-62`（`isSafeId(kind)+isSafeId(deviceId)+key` 非空 → `path.relative(outDir,target)` 越界断言 → 否则 `skipped.invalid+=1`）。

---

## 2. 新发现缺陷（由 366519d 引入或残留）

### P1-A（P1-3 同族残留）`init` 用未校验 `device.id` 拼 epoch 路径 → 仍能写到数据仓外
- 位置：`packages/pi-relay-core/commands/init.mjs:149`（`const epochFile = path.join(newDataDir, 'sync', \`epoch-${deviceId}.json\`)`）与 `init.mjs:121`（`existingEpoch` 同形状拼路径，读）；`init.mjs:142` 的 `deviceId` 来自 `cfgCtx.deviceId`（= `PI_DEVICE_ID` 或 `[device].id`），**未走 `assertSafeDeviceId`**；`init.mjs:218` 直接 `writeJsonAtomic(epochFile, …)`。
- 复现（见 §1 P1-3 表）：`PI_DEVICE_ID='../../../../pwn3' init --json` → RC=0，写出 `/tmp/rv2/H1c/.local/share/pi-relay/pwn3.json`（仓外）；同时 `config.toml:10` 落 `id = "../../../../pwn3"`（之后每次 `sync` 才报错，问题被推迟暴露）。
- 与 P1-3 是同一威胁面（环境变量/配置可控 → 任意路径 JSON 写），上轮即判 P1，故同级。
- 最小修复（2 行）：`init.mjs` 里对 `deviceId` 调 `assertSafeDeviceId(deviceId)`（import 自 `../util.mjs`），并把 `epochFile`/`existingEpoch` 改成 `epochPath(newDataDir, deviceId)` / `readJson(epochPath(...))`（`sync/store.mjs:207` 已有校验版）。
- 补偿测试：`hardening.test.mjs` 增一条 `PI_DEVICE_ID='../../../x' init` → rc=2 且 `findNames(root,'x')` 为空。

### P1-B（P1-1 修复引入的回归）`init` 之后旧 `save/close/inbox/harvest/take/status` 不再指向旧共享数据仓
- 机理：全仓只有**一个** `data.repo_dir`，既是新「对象数据仓」又被老命令当作「旧共享数据仓（`status/ next/ sessions/ notes/`）」使用；而 `config.mjs:300` 的旧布局回退只在**没有配置文件**时生效。366519d 让 `init` 把 `[data].repo_dir` 写成 XDG 对象仓（`init.mjs:47`），于是 `init` 一跑，老命令就再也找不到 `~/pi-relay`。
- 复现（夹具 `/tmp/rv2/H6`：旧仓含 `status/{pc,xuqianhui}.json` + `notes/*.md`）：
  - init 前 `status --json` → `data_dir=/tmp/rv2/H6/pi-relay`，`local_state={"host":"xuqianhui","repos":[…]}`（读到了旧 `status/xuqianhui.json`）。
  - init 后 `status --json` → `data_dir=…/.local/share/pi-relay/repo`，**`local_state: null`**；`legacy.readable` 仍是 `true`（说明只是没人去读它）。
  - 同一配置加 `--data-dir <旧仓>` → `local_state` 又变回对象（证明唯一原因就是 `[data].repo_dir` 变了）。
  - 对照 `git show d8b5960:packages/pi-relay-core/commands/init.mjs:46` 旧版写的是 `repo_dir = cfgCtx.paths.dataDir`（在旧机器上就是 `~/pi-relay`），所以这是 366519d 新引入的行为改变。
- 受影响调用点（都读 `cfgCtx.paths.dataDir` 拼旧共享面路径）：`commands/inbox.mjs:11`（`notes`）、`commands/close.mjs:66`（写 `notes/<host>-<date>.md`）、`commands/harvest.mjs:178`（`status`）、`commands/take.mjs:38,46`（`notes`）、`gitops.mjs:245,255`（`status/<host>.json` 读写）、`shared-data.mjs:191,194`（`next/ sessions/`）、`publish.mjs:92,142`（`publish`/`pullself` 的仓根）。
- 后果（与设计冲突）：`docs/implementation-plan.md:90`（D1）明确「`sync` 只写 `objects/ views/ sync/`，绝不写 `status/ next/ sessions/ notes/`（这两面仍归旧 `save/close/inbox`）」、「旧 `~/pi-relay` … 只读回退 `status/next/sessions/notes`」。现在老命令失明（找不到旧 notes/status），而且 `close`/`save --publish` 会把 `notes/`、`status/` 写进**新对象仓**并提交到 `sync/v1` 分支（`publish.mjs:103` `ownRelayPaths` 只按 pathspec 加旧共享面，但仓根已是对象仓）——正好把 D1 禁止的「一个仓既数据又对象」反过来实现了。
- 最小修复（择一，需产品/设计口径确认）：
  1. 老命令改用「共享面根」解析：`paths.sharedDir = legacy.readable ? legacyDir : paths.dataDir`，`inbox/close/harvest/take/gitops/shared-data/publish` 改用它（`sync/status/doctor/resolve/export` 继续用 `paths.dataDir`）；
  2. 或 `config.mjs` 增加一个派生键 `paths.sharedDataDir`（`sources['data.repo_dir']` 显式为 config 且 `legacy` 可读时取 legacy），老命令只改 import。
  - 不建议的第三种：`init` 把 `repo_dir` 写回旧仓（等于回退 P1-1）。
- 补偿测试（H6 场景）：`init` 后 `status --json` 仍能读到 `status/<host>.json`（`local_state !== null`），且 `close --dry-run`/`save --dry-run` 的目标路径仍在旧仓。

### P2-A 冲突再分歧的「保留 picked 历史」只维持一轮
- 位置：`packages/pi-relay-core/sync/views.mjs:54-61`（新分支写入 `{...conflict, resolved:false, picked: prev.picked}`），但下一次 `buildViews` 会走 `if (!prev || !prev.resolved)` 分支用**不含 `picked`** 的 `conflict` 覆盖它。
- 实测（`/tmp/rv2/reconflict.mjs`）：
  ```
  run1 conflicts=1 files=1
  resolve ok=true  → resolved=true picked=ad52b8c9
  run2 conflicts=1 files=1 resolved=false picked=ad52b8c9 versions=2   ← 新测试断言的状态
  run3 conflicts=1 files=1 resolved=undefined picked=undefined keys=schema,kind,key,strategy,createdAt,winner,conflicts,versions
  run4 files=0 picked=undefined                                        ← 之后才稳定
  ```
- 影响：`hardening.test.mjs:295-305` 断言的 `picked` 历史在下一次 sync（`buildViews` 每次 sync 都会跑）即丢失；且该路径非幂等（第 2 次 build 仍重写冲突文件、`stats.conflictFiles` 多计 1）。
- 最小修复：`const base = prev && prev.picked && conflict ? { ...conflict, picked: prev.picked } : conflict;`（两条分支共用，始终带上历史 picked），或明确放弃「历史 picked」并把测试断言改成只验 `resolved:false`。

### P2-B `doctor` 不校验 `device.id` 格式，问题推迟到 `sync` 才暴露
- `commands/doctor.mjs:53` 的 `device_id_set` 只判非空。现在 `sync` 会因 40 多种形态直接 rc=2（`-leading`、`_x`、`device:1`、`user@host`、含空格、>128 字符），但 `doctor` 仍报 `ok:true`。
- 建议加一条 check `device_id_safe`（复用 `isSafeId`），detail 指向 `pi-relay init --force`。

### P2-C epoch 文件两套 schema 仍未统一（上轮 P2-4 未处理）
- `commands/init.mjs:218` 写 `{version:1, deviceId, epoch, at}`；`sync/engine.mjs:413-418` 写 `{schema:'pi-relay/sync-epoch/v1', deviceId, epoch, updatedAt}`。实测新仓 epoch 文件是前者。`readEpoch` 都认 `epoch`，不致错，仍建议统一。

### P2-D `writeNextFiles` 仍用裸 `host` 拼路径（既有代码，非本次 diff；但与新增的 `journal` host 白名单不一致）
- `packages/pi-relay-core/shared-data.mjs:42-43`：`path.join(nextRoot, host)`，`host` 来自 `--host`/hostname，未过 `isSafeId`；同轮 `locks.mjs:61` 已给 `journal` 加了 host 校验。建议后续把 host 也纳入同一白名单。

### P2-E `pi-relay --help` 退出码 2（既有）
- `packages/pi-relay-cli/bin/pi-relay.mjs:139`：无子命令时 `--help` 返回 2。CI/脚本里把 `--help` 当健康检查会误判。非本次 diff 引入。

### P2-F 上轮遗留、本轮未动的 P2（仍在，非阻断）
- P2-1 resolve 裁决结果不入仓（`sync/views.mjs:330-337`，跨设备不生效）。
- P2-6 多 remote（`[data] remotes` / `remote_candidates`）未实现（`protocol/index.mjs:105` 不在白名单，写了会 WARN）。
- P2-7 stale views 不清理（`views.mjs:358-383`）。
- P2-8 `pushWithRetries` 非 retryable 仍重试（`engine.mjs:256-258`，实测 `attempts:3`）。
- P2-9 usage 列 `--all` 但 sync 未用；P2-10 `import` 的 `would_apply` 重复项。

---

## 3. 回归门禁实测（G11 + 关键数字）

| 命令 | 输出关键行 | 结论 |
|---|---|---|
| `timeout -k 10 180 npm test` | `ℹ tests 57 / ℹ pass 57 / ℹ fail 0 / skipped 0`，`duration_ms 1325.73`，RC=0 | **PASS**（上轮 49 → 57，新增 8 条 = `hardening.test.mjs`） |
| `node packages/pi-relay-cli/bin/pi-relay.mjs selftest` | `selftest: 15/15 passed`，RC=0（含 `objects.validate_and_redact` / `sync.namespace_isolation` / `sync.lww_conflict_double_keep` / `import.readonly_mirror_refused`） | **PASS** |
| `bash .pi/plans/pi-relay-sync-v1/gate.sh` | `PASS E1 surface / A1 protocol / B1 adapters / C1 core-sync / D1 cli`，`SUMMARY pass=5 fail=0 skip=0`，RC=0 | **PASS** |
| `gateplan check .pi/plans/pi-relay-sync-v1` | `SUMMARY FAIL=0 WARN=0 LEGACY=0 OK=1 SKIP=0`，RC=0 | **PASS** |
| `npm run check:hardcode` | `hardcode scan: OK (58 files, 0 hit)`，RC=0 | **PASS**（上轮 57 → 58，新增文件是 `test/hardening.test.mjs`，test 属豁免域，口径一致） |
| `npm pack --workspaces --offline` | 4 tarball（core 30 / adapters 12 / cli 4 / protocol 4 = **50 文件**），core 含 5 个 `sync/*.mjs`、0 个 `test/` | **PASS** |
| 解包冒烟 `/tmp/rv2/unpack` | `--help` 正常（rc=2 见 P2-E）；`selftest` `15/15 passed` | **PASS** |

旧测试未被改动：`git diff --name-status 8d3876b HEAD` 里 `locks-init.test.mjs` / `protocol-config.test.mjs` / `status-inbox.test.mjs` 均未变；`save dry-run with temp git repo` 在 `DEFAULTS.data.branch='sync/v1'` 下仍通过（`save/inbox` 不依赖该默认，只有 `engine.mjs:291` 用它）；`taskboard` 只读、`import` 拒绝、降级 rc=3、并发 LockBusy→rc=0 等既有断言全部仍绿。

代码抽查（`git show 366519d` 全量）确认的正确点：
- `util.mjs:95-118` 白名单实现正确（含 `length<=128`、`!== '.'/'..'`）；`store.mjs` 4 个路径函数 + `engine.mjs` + `locks.mjs:journal` 都接上了；
- `export.mjs:45-62` 双重防护（分量白名单 + `path.relative` 越界断言）+ `skipped.invalid` 计数，越界时不写任何文件；
- `init.mjs:130-136` 的 `newDataDir`/`writeToLegacy` 逻辑正确：`dataIsLegacy` 时改用 `paths.defaultDataDir`（`loadConfig` 恒设该键，`config.mjs:427`），`initDataRepo`/`writeEpoch` 用 `writeToLegacy` 兜底，避免任何写旧仓的路径；重复 init 幂等（device_id/epoch 稳定）；
- `engine.mjs:283-288` 旧仓拒绝发生在 `withLock` 与任何写盘之前（`assertSafeDeviceId` 也在其前），拒绝时零副作用（已实测）；
- `views.mjs:50-62` 新分支不会破坏「已解决且未再分歧」的冲突（`else if (stateDir)` 分支仍 `clearConflict` 只在 `!prev.resolved` 时）；
- `selftest.mjs:199-217` 三处 `runImport` 均传 `say`/`warn` stub，`--json` 单 JSON 成立；
- `store.mjs:262` 排序键笔误已修正（上轮 P2-11）；
- `DEFAULTS.data.branch='sync/v1'`（`protocol/index.mjs:10`）+ `engine.mjs:291` 兜底一致（上轮 P2-5）。

---

## 4. 是否建议合并

**BLOCK（不建议现在合并）**。

- 上轮 5 个阻断项：**全部已真修复**（§1 每条都有独立夹具/命令与实测数字）。
- 但同轮引入/残留 2 个 P1，且都属于「上轮已判阻断的同一类问题」：
  1. **P1-A**：`init.mjs:149/121` 仍用裸 `deviceId` 拼路径 → `PI_DEVICE_ID='../../../../pwn3' init` 实测写出仓外文件。**2 行可修**（调 `assertSafeDeviceId` + 改用 `epochPath()`）。
  2. **P1-B**：`init` 改写 `[data].repo_dir` 后，旧 `save/close/inbox/harvest/take/status` 丢掉 `~/pi-relay` 共享面（实测 `status --json` 的 `local_state` 由对象变 `null`），与 `docs/implementation-plan.md:90`（D1「两个面仍在旧仓」）冲突，且 `close/save --publish` 会把 `notes/ status/` 写进新对象仓。**需要设计口径确认后改解析层**（`paths.sharedDir` 或老命令改 import），改动仍在十几行内。
- P2（A–F）可延后到里程碑 2 前处理，其中建议顺手带走 **P2-A**（`views.mjs` 两分支共用带 `picked` 的元数据，1 行）。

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

## 附录：本轮夹具与复现脚本（均在 /tmp/rv2，可销毁重跑）

| 路径 | 内容 |
|---|---|
| `/tmp/rv2/pack` `/tmp/rv2/unpack` | `npm pack` 产物与解包 node_modules（P0-1） |
| `/tmp/rv2/H3/home/pi-relay` | 旧布局夹具（P1-1，含 relays/lanes/status/next/sessions/notes + git main） |
| `/tmp/rv2/H3b` | 无配置 + 旧布局夹具（P1-1「直接 sync 被拒」） |
| `/tmp/rv2/customrepo` | 正常自定义数据仓（不误杀验证） |
| `/tmp/rv2/H1c/.local/share/pi-relay/pwn3.json` | P1-A 逃逸证据文件 |
| `/tmp/rv2/H1` | 常规 HOME（init + selftest 夹具） |
| `/tmp/rv2/H4/{repo,out}` + `/tmp/rv2/mkevil.mjs` | P1-4 恶意对象夹具与 export 输出 |
| `/tmp/rv2/H6` `/tmp/rv2/H7` | P1-B 旧共享面夹具（status/notes/relay.tsv/lanes.tsv + git main） |
| `/tmp/rv2/reconflict.mjs` | P2-A 冲突再分歧 4 轮 buildViews 复现脚本 |

未使用、未触碰：`~/pi-relay` 活仓、`~/.pi/agent` 真实目录、任何真实凭据；worktree `git status --short` 复核后仍为空（未改源码）。
