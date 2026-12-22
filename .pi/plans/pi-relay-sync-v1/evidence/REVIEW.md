# pi-relay 对象同步层 v1 — 独立复核报告（REVIEW）

- 复核对象：工作树 `/home/xuqianhui/worktrees/agent-extras/pi-relay`，分支 `agent-extras-p2/pi-relay`，HEAD `d8b5960`（`d8b59607a882d7eec6761e436c88f22ec6df6a82`）
- 复核方式：只读检查 + 临时 HOME 夹具复跑（全部夹具在 `/tmp/rv/H1`、`/tmp/rv/H2`、`/tmp/rv/H3`、`/tmp/rv/pack`、`/tmp/rv/unpack`；**未修改任何源码、未 commit/push、未联网、未触碰 `~/pi-relay` 活仓与真实 `~/.pi/agent`、未读真实凭据**）
- 结论：**FAIL（不建议现在合并）** —— 1 个 P0（npm 打包漏 `sync/`，安装后 CLI 直接 import 失败）+ 4 个 P1（旧仓被当数据仓写入 / `selftest --json` 污染 / deviceId 路径穿越 / `export --out` 路径穿越），其余 12 项门禁实测全部达标。
- 关键数字：`npm test` **49/49 pass**；`selftest` **15/15**；`gate.sh` **pass=5 fail=0 skip=0**；`gateplan check` **OK=1 FAIL=0 WARN=0**；`check:hardcode` **57 files / 0 hit**；缺陷 **17 条（P0×1、P1×4、P2×12，见 §12）**。

---

## 1. G11 回归（测试 / selftest / gate / gateplan）

| 命令 | 输出关键行 | 结论 |
|---|---|---|
| `timeout -k 10 180 npm test` | `ℹ tests 49 / ℹ pass 49 / ℹ fail 0`，`duration_ms 1344.37`，real `0m1.430s` | **PASS** |
| `node packages/pi-relay-cli/bin/pi-relay.mjs selftest` | `selftest: 15/15 passed`，`RC=0`（原 11 项 + 新增 4 项：`objects.validate_and_redact`/`sync.namespace_isolation`/`sync.lww_conflict_double_keep`/`import.readonly_mirror_refused`） | **PASS**（但 `--json` 有污染，见 §2/P1-2） |
| `bash .pi/plans/pi-relay-sync-v1/gate.sh` | `PASS E1 surface / PASS A1 protocol / PASS B1 adapters / PASS C1 core-sync / PASS D1 cli`，`SUMMARY pass=5 fail=0 skip=0`，`GATE_RC=0` | **PASS** |
| `gateplan check .pi/plans/pi-relay-sync-v1` | `SUMMARY FAIL=0 WARN=0 LEGACY=0 OK=1 SKIP=0`，`RC=0` | **PASS** |

补充：原 3 个测试文件（`locks-init`/`protocol-config`/`status-inbox`）**未被修改**（`git diff --name-status 8d3876b HEAD` 里没有它们），旧 selftest 11 项名称/语义未变。

---

## 2. G1 默认拒绝凭据

夹具（`/tmp/rv/H1`，自建假串，全部为伪造）：
`~/.pi/agent/auth.json`（`sk-AAAA…1234` + `ghp_ZZZZ…1234`）、`~/.pi/wechat/credentials.json`（`sk-WECHAT…`）、`~/.config/pi-hub/token`（32 位 hex `abcdef0123456789abcdef0123456789`）、`~/.pi/agent/mcp.json`（`ghp_MCP…`）、`~/.pi/agent/trust.json`（`AKIAIOSFODNN7EXAMPLE`）、`mailbox/presence/3759532.json`（`token` 32hex）、`board.db` 的 `locks_json` 内嵌 `token`、session jsonl 里 `sk-LEAKSLEAKS…`。

- 命令：`HOME=/tmp/rv/H1 node …/pi-relay.mjs init --json` → `sync --dry-run --json` → `sync --json`
- `--dry-run` 关键行：`written 13 / skipped_big 1 / skipped_type 2`，`redacted_fields: ["firstUserText","last_user","locks_json.locks[0].token"]`
- `sync` 关键行：`written 13, views 13, invalid 0, rc 0, commit.committed true`
- 产出仓 grep：`grep -rInE 'sk-[A-Za-z0-9]{10,}|ghp_[A-Za-z0-9]{10,}|AKIA[0-9A-Z]{16}|abcdef0123456789abcdef0123456789|hunter2|deadbeefdeadbeefdeadbeefdeadbeef|LEAKSLEAKS|INJECT-TEXT' . --exclude-dir=.git` → `GREP_RC=1 lines=0`（**0 命中**）
- 对象内验证：`locks_json` → `"{\"locks\":[{\"owner\":\"me\"}]}"`（嵌套 token 键被删除并记入 redactedFields）；`session.index/ss-1` 的 `firstUserText` = `"第一个用户文本 [redacted]"`（值模式兜底生效）；`<project_instructions>` 注入文本未进对象
- `--json` 输出中同样无明文（dry.json / sync.json / import.json 均 grep 0）

**PASS**（凭据路径未被采集；`redacted_fields` 行为符合 §3.4）

---

## 3. G2 大件 / 类型过滤

夹具：`state/auto/next/big.json` = 9 435 240 B；`state/auto/blob.sqlite` = 2 MB；`sessions/--tmp-proj--/subagent-artifacts/sub.jsonl`（64 KB）；`session-327257.json` = 0 B。

- `sync --dry-run --json`：`skipped_big: 1`、`skipped_type: 2`、`written: 13`（big.json 未进对象；subagent-artifacts + 无 sessionId 的 `presence/999.json` 计入 skipped_type）
- 数据仓 `git ls-files` 只有 `objects/ views/ sync/` 三类，**无 `blobs/` 目录**（`max_blob_mb=0`，manifest `capabilities.blobs:false`）
- taskboard 只读：`sha256sum board.db` 同步前后均为 `e9c958d56d587f0dc1441f9a9c8b480617d141cdc413823ba0b435a0dad27e15`；`state/taskboard/` 下无 `-wal`/`-shm` 新文件
- 代码侧：`adapters/lib/sqlite.mjs` `DatabaseSync(dbPath,{ readOnly: true })` + `READ_ONLY_SQL` 正则（只允许 SELECT/PRAGMA/WITH）；实测 `db.exec("UPDATE …")` → `readOnly blocks writes: ERR_SQLITE_ERROR`（**真只读**）

**PASS（带一处小口径偏差，见 P2-2）**：0 字节 `session-327257.json` 与 2 MB `.sqlite` 是**静默跳过**，未计入 `skipped_big`/`skipped_type`（`readJsonBounded` 返回 `reason:'empty'`，`auto-session.mjs:96-98` 只对 `big`/`denied|symlink|escape` 计数）。

---

## 4. G3 剥离本机字段

夹具值含 `pid=3759532 / procStart=3130756 / token=32hex / host / tmux / bootId / fromPid=3759532 / dev=66306 / ino=33444866`，`board.db` 行含 `last_token` 位（未建该列，等价验证用 `leases.token`/`pid`/`proc_start`/`host`）。

- 扫描全部对象 value 的禁用键（含大小写归一，脚本见 §附录）：`object count: 13`、`banned-key hits: 0`
- key 语义：`objects/auto.next/…/af9e0ccb-e506-4115-95c2-8e73da7a58a7.json`（= sessionId，非文件名 stem `bd3390e5`）；`objects/mailbox.presence/…/sess-3759532.json`（= sessionId，非 pid 文件名 `3759532`）
- `mailbox.presence` value = `{sessionId, contractVersion, sessionFile, cwd, name, mode, busy, startedAt, heartbeatAt}`（`host/tmux/bootId/token/pid/procStart` 全部不在）
- `session.history.meta` value = `{v, sessionFile, size, updatedAt}`（`dev/ino` 不在）
- 递归/大小写：`redact()` 实测对 `PID`/`ProcStart`/`locks_json` 嵌套 JSON 生效（`adapters.test.mjs:578` `redact() handles case-insensitive fields, value patterns and nested JSON strings` 通过）；黑名单命中是「删键」，不会把合法字段改名或破坏 schema（13 个对象全部通过 `validateObject`，`invalid: 0`）

**PASS**（备注：`REDACT_DENY_KEYS` 把 `dev/ino/host/boot/instance/startTime` 设为全局黑名单，比 §3.4 的「按 kind 覆盖」更严；当前 10 个 kind 无合法同名字段，未观察到误删，但未来 kind 若需要 `host`/`startTime` 会被静默剥掉）

---

## 5. G4 命名空间隔离

- 第二设备：`HOME=/tmp/rv/H2`（device `d17bf1ad-6d23-40fb-ad34-a7d7b9f36151`）→ `sync --data-dir <H1 数据仓> --json`：`written 8, views 13, views_written 8`
- 目录：`ls objects/auto.next/` → `8d815f77-…`、`d17bf1ad-…` 两个设备目录并存
- 提交路径（`git show --stat HEAD`）：`objects/*/d17bf1ad-…/*`（只含自身 deviceId）+ `sync/epoch-d17bf1ad…`、`sync/manifest-d17bf1ad…` + 派生 `views/*`；**未触碰对方 objects 目录**
- 代码：`engine.mjs:208-219` `ownPathspecs()` 只拼 `objects/<kind>/<deviceId>`、`views`、`sync`；`engine.mjs:223` `git add -- …specs`；全仓 `grep -n "add\", '-A'\|\"-A\""` 无 `add -A`（`commitOwn` 只用显式 pathspec）
- 双设备 run 后 `git status --short` 干净、无跨设备覆写；每设备 manifest 独立（`sync/manifest-<自身>.json`）

**PASS**

---

## 6. G5 LWW / CAS 冲突双留 + resolve

- LWW：H1 `auto.next` at=`2026-12-22T02:00Z` vs H2 同 key at=`03:00Z` → H2 sync 输出 `conflicts[]` 含 `reason:"lww"`、`devices:[8d815f77…,d17bf1ad…]`、`hashes:[2 个]`；`objects/auto.next/<两设备>/af9e0ccb….json` 双版留在盘；`views/auto.next/af9e0ccb….json` winner=`d17bf1ad`（较新）
- CAS：两设备同 task 同 version=8 不同 title → `conflicts[]`：`{kind:"taskboard.task",key:"t-20261222-aaaaaa",strategy:"cas",conflicts:[{reason:"cas",detail:"same task version 8 modified on multiple devices",devices:[2],hashes:[2]}]}`；`t-…bbbbbb` 同 version=10 同理
- lease 争抢告警：`{kind:"taskboard.lease",strategy:"or-set-ttl",conflicts:[{reason:"lease-contention",detail:"2 active declarations on task t-20261222-aaaaaa; not stealing lock"}]}`，winner=null（真实现，非表面）
- 终态保护（直接调 `mergeGroup`）：`done@9` vs `doing@12` → `winner state: done version: 9`，`conflicts:[{"reason":"terminal-protection","detail":"non-terminal version >= terminal version 9"}]`
- `state/conflicts/` 有记录：H2 的 `~/.local/state/pi-relay/conflicts/` 下 6 个文件（auto.next / handoff.pointer / session.index / taskboard.lease / taskboard.task×2）
- `resolve`：`resolve --list --json` → `conflicts: 6 resolved: 0`；`resolve --kind auto.next --key af9e0ccb… --pick remote --json` → `ok:true, picked.deviceId=8d815f77…`（remote 版），随后 `views/auto.next/af9e0ccb….json` `winner=8d815f77…, resolved:true, conflicts:[]`，`state/conflicts/auto.next/af9e0ccb….json` `resolved:true, picked:{…}`；`objects/` 两版仍在（双版永留）

**PASS**（两点设计层面注意：P2-1 resolve 结果不在仓内 → 其他设备下一次 `buildViews` 会把 views 回退；P2-3 解决后再次分歧时冲突文件不更新）

---

## 7. G6 只读镜像（sync 不写本机 / import 拒绝）

- sync 前后夹具 HOME 全文件 hash 对比：`find /tmp/rv/H1 -type f -not -path '*/.local/*' -not -path '*/.config/pi-relay/*' -exec sha256sum {} + | sort` → `diff` **无差异**（21 → 21 行）
- `sync --dry-run` 前后整 HOME 文件清单 `diff` → **0 变化**（不含任何新文件）
- `import` 非 dry-run：`RC=1`，`{"ok":false,"refused":true,"reason":"read-only-mirror","writableKinds":[]}`；前后 HOME hash `diff` → `import: 0 file changes in HOME`
- `import --dry-run`：`RC=0`，`would_apply` 列出 planned（不写盘）
- 代码：`commands/import.mjs:112` `WRITABLE_KINDS = Object.freeze([])`，`runImport` 内无任何写调用（只 `readAllObjects`）；所有 adapter `canWriteLocal = false`，全包 grep 无 `writeFileSync/appendFileSync/mkdirSync` 落在 `~/.pi` 路径（写操作只在 core 的 store/util/state 侧，且只写 `objects/views/sync/state`）

**PASS**

---

## 8. G7 幂等增量 / 断点

- 第 2 次 `sync --json`：`written 0 / unchanged 13 / views 13 / views_written 0 / manifest {before 1, after 1} / commit {committed:false, reason:"clean"}`，`git log` 无新提交
- 改 1 个 `next/bd3390e5.json` 后再跑：`written 1 / unchanged 12 / views_written 1 / manifest {before 1, after 2}`（seq 单调 1→2），`git show --stat HEAD` 只有 `objects/auto.next/…/af9e0ccb….json`、`sync/manifest-….json`、`views/auto.next/….json` 三个文件
- hash 去重：`store.mjs:87-92` 按 `kind+key+hash+deviceId` 相同即 `unchanged`（自测 `sync.lww_conflict_double_keep` 断言 `dup.written===0 && dup.unchanged===1`）
- 0 字节/截断 object：`store.mjs:138-156` `readAllObjects` 跳过并计数（`skipped.empty/invalid`）；`engine.mjs:362` `pruneEmptyObjects` 清理；单测覆盖
- 断点/降级：`git remote add origin /tmp/rv/does-not-exist.git` → `sync` **RC=3**，`{"ok":false,"rc":3,"degraded":true,"pull":{"rc":1,"strategy":"failed"},"push":{"rc":128,"attempts":3}}`，本地进度保留；非 JSON 输出 `DEGRADED sync …` + `RC2=3`
- dry-run 不写盘不联网：`pull/push` 均 `{skipped:true}`；`engine.mjs:324,354,390,431` 均以 `dryRun` 短路

**PASS**（P2-8：`pushWithRetries` 的 `if (!retryable && i >= attempts) break;` 使非 retryable 错误也会重试到 `attempts` 次）

---

## 9. G8 无硬编码

- `npm run check:hardcode` → `hardcode scan: OK (57 files, 0 hit)`
- 覆盖范围核验（`scripts/check-hardcode.mjs:7-12`）：`TARGETS = ['packages/pi-relay-protocol','packages/pi-relay-adapters','packages/pi-relay-core','packages/pi-relay-cli']` —— 新包 `pi-relay-adapters` 已纳入（基线 13 文件 → 57 文件）
- 手动 grep（不带 `--exclude-dir=test` 之外，覆盖非测试源码）：
  `grep -rnE '/home/|xuqianhui|git\.ustc\.edu\.cn|\b([0-9]{1,3}\.){3}[0-9]{1,3}\b' packages/* scripts --include='*.mjs' --include='*.json' --exclude-dir=test` → 只有 `scripts/check-hardcode.mjs:19-20` 自己的正则字面量（预期）
- 路径派生合规：`adapters/lib/scan.mjs:30,52` `os.homedir()`；`core/config.mjs:179,202` `env.HOME ? path.resolve(env.HOME) : os.homedir()`；XDG 全部 env 或 home 派生
- 备注：`ALLOW` 豁免 `packages/*/test/`（含 fixtures），与计划一致；抽查测试夹具里只有 `/tmp/...` 假路径

**PASS**

---

## 10. G9 旧数据仓兼容 / 身份 + G10 无 state 入仓

夹具 `/tmp/rv/H3/pi-relay`（git 仓 main 分支，含 `status/{pc,xuqianhui}.json`、`next/pc/`、`sessions/pc/`、`notes/`、`relay.tsv`、`lanes.tsv`）：

- `status --json`（init 前）：`data_dir=/tmp/rv/H3/pi-relay`、`legacy:{repo_dir:…pi-relay, readable:true}`、`local_state_host:"xuqianhui"`（读旧 `status/xuqianhui.json` 成功，仓内 `repos:1`）；`--host pc` 也读出 `status/pc.json`（别名/命名空间归一有效，`gitops.mjs:254-267`）
- `init` 两次：`device_id` 均为 `142be2bc-db3f-432b-b9cc-7b6f0ab5d010`（`stable: true`，`uuid v4: true`），第二次 `created:{config:false,data:false}`
- `doctor --json`：`ok:true`、`device.id` 为 UUID、`source:"config"`、`legacy.readable:true`、`adapters.count:7`、8 项 checks 全 `ok`；对输出 grep `token` 只出现 `token_env`/`token_file`（**无 token 值**，无明文凭据）
- 旧命名空间未被改写：`git -C /tmp/rv/H3/pi-relay status --short` 干净、`ls-files` 里 `status/` 仍只有 `pc.json`+`xuqianhui.json`（未新增 `status/<uuid>.json`）、`next/ sessions/ notes/` 未变
- **但**：`init` 把 `data_dir` 定成了**旧仓本身**，`sync` 随后在旧仓 `main` 上提交 → `1125d84 sync(142be2bc-…): objects 0 views 0`，新增跟踪文件 `sync/epoch-142be2bc….json`、`sync/manifest-142be2bc….json`（详见 **P1-1**，G9 语义「旧仓只读回退」被破坏）
- G10：`git -C <data repo> ls-files | grep -E '\.lock|journal|^state/'` → `G10_GREP_RC=1`（0 命中）；`ls-files` 顶层只有 `objects`、`views`、`sync`（`H1` 数据仓 28 文件同样只落在三者）

**G9：PARTIAL（身份/只读回退/不泄 token 均 PASS，但「旧仓不写」FAIL → P1-1）；G10：PASS**

---

## 11. npm 打包冒烟（重点项）

- 命令：`npm pack --workspaces --pack-destination /tmp/rv/pack --offline` → 4 个 tarball（core 44.5 kB/25 files、adapters 12.5 kB、cli 4.1 kB、protocol 7.3 kB）
- 文件清单核验 `tar tzf`：
  - `pi-relay-protocol`：`index.mjs`、`objects.mjs` ✓
  - `pi-relay-adapters`：`index.mjs` + `adapters/`（7 个）+ `lib/`（redact/scan/sqlite）✓
  - `pi-relay-cli`：`bin/pi-relay.mjs` + `index.mjs` + `README.md` ✓
  - `pi-relay-core`：`commands/`（含 sync/export/import/resolve）✓、`*.mjs`（config/locks/publish/…）✓ —— **但完全没有 `sync/` 目录**（engine/store/merge/views/manifest 5 个文件缺失）
- 解包冒烟（把 4 个 tarball 解到 `/tmp/rv/unpack/node_modules/*`）：
  - `node node_modules/pi-relay-cli/bin/pi-relay.mjs --help` → `Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/tmp/rv/unpack/node_modules/pi-relay-core/sync/store.mjs' imported from …/pi-relay-core/selftest.mjs`
  - `… selftest` → 同样 `ERR_MODULE_NOT_FOUND … pi-relay-core/sync/store.mjs`
  - 手工把 `sync/` 复制进解包目录后：`--help` 正常（列出 sync/export/import/resolve），`selftest: 15/15 passed` → 证明**唯一**缺口就是 `packages/pi-relay-core/package.json` 的 `files` 未含 `sync`
- `exports` 一致性：core `"./*": "./*"` 可导出 `sync/*.mjs`（只要文件在包里）；tarball **不夹带** `test/`、`.pi/`、`scripts/`（`doctor` 的 `hardcode_gate` 对缺失脚本已做优雅跳过 `doctor.mjs:245-250`）

**FAIL（P0-1）**

---

## 12. 代码抽查（找真 bug）

已逐文件读过：`sync/{engine,store,merge,views,manifest}.mjs`、`config.mjs`、`commands/{sync,export,import,resolve,status,doctor,init}.mjs`、`cli/bin/pi-relay.mjs`、`adapters/lib/{redact,scan,sqlite}.mjs`、7 个 adapter、`locks.mjs`、`util.mjs`、`publish.mjs`、`protocol/{index,objects}.mjs`。

已确认的正确点（举例）：
- 半写/竞态：`util.mjs:33-39` tmp+`rename` 原子写；`store.mjs:36-45` 内容相同不重写；临时文件名含 `.tmp-` 且 `listObjectFiles`/`listConflicts` 过滤（`store.mjs:112,250`）
- 并发：`withLock(stateDir,'sync')`（`engine.mjs:290`）+ `commands/sync.mjs:32-35` 把 `LockBusyError` 折算 rc=0（单测覆盖）
- 错误退出码：未知 adapter → 2（实测 `sync --adapter nope` RC=2）、未知命令 2、`resolve` 缺参 2、`import` 拒绝 1、`sync` 降级 3
- `--json` 单 JSON：`sync/status/doctor/export/import/resolve` 实测 stdout 均可 `JSON.parse`（**除 `selftest --json`，见 P1-2**）
- `session-index` 尾读：70 MB 夹具（`truncate` 后追加）→ `entry.size > 64MB` 走 `readTailText(256KB)`、丢弃首条半行（`session-index.mjs:134-142`），结果 `{sessionId:"huge-9999"(文件名回退), lastActivity, firstUserText/last_user 120 上限, last_assistant 200 上限, messages:2}`，不 OOM、`cwd` 空（预期：头部被裁）
- `taskboard` 只读：`sqlite.mjs:43-50` `readOnly:true` 实测阻断写；`.db` hash 前后一致、无 wal/shm
- `import` 不可能写盘（见 §7）
- `views` 确定性：`buildViews` 按 kind/key 排序遍历（`views.mjs:357-360`），`sortEntries` 按 deviceId→time→hash 排序；第二次运行 `views_written 0`（内容比对 `store.mjs:184-194`）→ 可重放
- git push：单 remote + 3 次重试 + 每轮先 `pull --rebase --autostash` + rebase 失败 `abortRebase`（`engine.mjs:158-173,240-262`），不 force push（推送形式 `HEAD:refs/heads/<branch>`）

### 缺陷清单（严重级）

#### P0
**P0-1 打包漏 `sync/` 目录 → 安装后 CLI 无法启动**
- 位置：`packages/pi-relay-core/package.json:19-23`（`"files": ["*.mjs","commands","README.md"]`）
- 证据：`tar tzf pi-relay-core-0.2.0.tgz` 无 `sync/*`；解包后 `node node_modules/pi-relay-cli/bin/pi-relay.mjs --help` → `ERR_MODULE_NOT_FOUND … pi-relay-core/sync/store.mjs`；补上 `sync` 后 `--help` 与 `selftest 15/15` 均通过
- 最小修复：`files` 加 `"sync"`（并补一条 `npm pack` 冒烟断言，防回归）

#### P1
**P1-1 旧 `~/pi-relay` 被当作数据仓写入（违背 D1/G9）**
- 位置：`packages/pi-relay-core/config.mjs:298-305`（`sources['data.repo_dir']==='default' && !fileObj` 时改指 `~/pi-relay`）+ `commands/init.mjs:140-145`（`dataIsLegacy` 只跳过 `git init`/epoch，仍把 `repo_dir` 写进配置）+ `sync/engine.mjs`（未校验 `repoData === legacyDir`）
- 证据（夹具 H3，模拟真实 PC 布局）：`init --json` → `data_dir:"/tmp/rv/H3/pi-relay"`；随后 `sync --json` → `commit.committed=true`；旧仓 `git log` 出现 `1125d84 sync(142be2bc-…): objects 0 views 0`，`git ls-files` 新增 `sync/epoch-*.json`、`sync/manifest-*.json`（真实 PC 上 `~/pi-relay` 带 origin=ustc，下一次 push 会把对象同步噪声推进旧 main）
- 最小修复：`init` 在 `dataIsLegacy` 时把 `[data].repo_dir` 写成 XDG 默认值（并 warn），或 `syncEngine` 在 `path.resolve(repoRoot) === path.resolve(legacyDir)` 时以 `EXIT.USAGE`(2) 拒绝并提示先 `init`；补偿测试：H3 场景断言旧仓 `git status --short` 干净、`ls-files` 不含 `sync/`

**P1-2 `selftest --json` stdout 被污染（破 CLI `--json` 单 JSON 契约）**
- 位置：`packages/pi-relay-core/selftest.mjs:199` `await runImport({ cfgCtx })` 未传 `say`，落到 `commands/import.mjs:186` 的 `console.log("WOULD-APPLY …")`
- 证据：`node …/pi-relay.mjs selftest --json > st.json` → `JSON.parse` 失败 `Unexpected token 'W', "WOULD-APPL"...`，stdout 首行是 `WOULD-APPLY auto.next	imp-1	-> imp-1.json`（该行由本次 diff 引入：`git diff 8d3876b HEAD -- selftest.mjs` 显示 `+ const a = await runImport({ cfgCtx });`）
- 最小修复：给该调用传 `say: () => {}`、`warn: () => {}`（`selftest.mjs:199`）

**P1-3 `device.id` 未做路径安全校验 → 写到数据仓外**
- 位置：`sync/engine.mjs:276`（只 `trim()`）、`sync/store.mjs:28-34`（`path.join(repo,'objects',kind,deviceId)`）、`store.mjs:200-206`（`sync/manifest-${deviceId}.json`）、`locks.mjs:190-198`（`journal-${deviceId}.jsonl`）
- 证据：`PI_DEVICE_ID='../../../../pwn' node … sync --json` → `written 13`，文件落在 `/tmp/rv/H1/.local/share/pwn/ss-1.json`、`/tmp/rv/H1/.local/pwn.jsonl`、`repo/pwn.json`（仓外）；`git add` 报 `fatal: objects/auto.next/../../../../pwn：… 在仓库之外`
- 最小修复：`objectPath`/`manifestPath`/`journal` 前用同一个 `safeComponent`/显式白名单（`/^[A-Za-z0-9][A-Za-z0-9._-]*$/` 且不含 `..`）校验 `deviceId`，非法直接 `EXIT.USAGE`

**P1-4 `export --out` 用远端对象的 `namespace.deviceId` 拼路径 → 可写出 outdir 之外**
- 位置：`commands/export.mjs:82-86`（`path.join(outDir,'objects',obj.kind,deviceId,fileKeyOf(obj.key))`），`readAllObjects` 对 `namespace.deviceId` 只校验非空（`protocol/objects.mjs:130-133`）
- 证据：在数据仓放一个 `namespace.deviceId="../../../../pwned-export"` 的对象（`objects/auto.next/fakedev/k1.json`，`validateObject` 通过）→ `export --from … --out /tmp/rv/H3/outdir2` 后 `/tmp/rv/pwned-export/k1.json` 被写出（逃出 outdir）；`../../escaped-dir` 变体写出 `outdir/escaped-dir/k1.json`
- 最小修复：`export.mjs` 落盘前对 `deviceId` 走与 P1-3 同一校验（非法则跳过并计入 `skipped.invalid`），或加 `path.relative(outDir, target)` 越界断言

#### P2（报告用，不阻断）
1. **resolve 结果不入仓**（`sync/views.mjs:330-337,362-366`）：`resolutions` 只读本机 `state/conflicts`；实测 H2 上 `resolve --pick remote` 后，H1 再 `sync` → `views/auto.next/af9e0ccb….json` winner 回退为 `d17bf1ad`（`resolved` 变 `undefined`、`conflicts:1`）。设计如此（§2.2 冲突元数据只在 state），但「裁决」跨设备不生效，需在文档或里程碑 2 明确。
2. **跳过计数口径**（`adapters/adapters/auto-session.mjs:95-98`、`lib/scan.mjs:255-258`）：0 字节 session / 2MB `.sqlite` 静默跳过，未计 `skipped_big`/`skipped_type`（G2 期望口径）。建议 `reason==='empty'` 也给 `noteType`。
3. **冲突解决后再次分歧时冲突文件不更新**（`sync/views.mjs:369-374`）：实测「resolve → 新写一版 → buildViews」返回 `stats.conflicts=1`，但 `state/conflicts/auto.next/k.json` 仍 `resolved:true` 且 winner 是旧 hash；`resolve --list` 会误报已解决。修：`prev.resolved` 且新 conflict 时覆盖为新冲突（保留 `picked` 历史）。
4. **epoch 文件 schema 两套**：`commands/init.mjs:208` 写 `{version:1, deviceId, epoch, at}`，`sync/engine.mjs:406-411` 写 `{schema:'pi-relay/sync-epoch/v1', deviceId, epoch, updatedAt}`（`readEpoch` 都认 `epoch`，不致错，仅不一致）。
5. **`DEFAULTS.data.branch` 仍是 `'main'`**（`protocol/index.mjs:10`），`engine.mjs:284` 兜底也是 `'main'`；只有 `init` 生成的 config 才写 `sync/v1`（`init.mjs:48`）。无 config（纯 env/`--data-dir`）时会把对象推/拉到数据仓 `main`，与 §2.1「orphan 分支 sync/v1」不符。建议 `DEFAULTS.data.branch` 改 `'sync/v1'`（旧 `save` 用 `publish.mjs`/`gitops` 的当前分支，不依赖该默认，需回归 `npm test`）。
6. **多 remote 未实现**：§2.5 可选 `[data] remotes`/`remote_candidates`，`SECTION_KEYS.data`（`protocol/index.mjs:105`）不含这两键（写了会 WARN），`engine.mjs:320,437` 只推单个 `data.remote`。
7. **stale views 不清理**：对象/键消失后 `views/<kind>/<key>.json` 留在盘上（`views.mjs:358-383` 只遍历现存分组）。
8. **push 非 retryable 仍重试**（`engine.mjs:256-258`）：`if (!retryable && i >= attempts) break;` 在 `i<attempts` 时恒不成立；实测远端不可达时 `attempts:3`（3 次冗余尝试 + 每轮 `pull --rebase`）。
9. **usage 列了 `--all`** （`cli/bin/pi-relay.mjs:68`）但 `sync` 未使用该标志（仅解析）；§5 G1 的 `sync --dry-run --all` 实际靠默认全量。
10. **`export --out` 对同一 key 多设备版本按目录分开**（`export.mjs:82-87`），但 `import` 的 `would_apply` 对同 kind/key 多版本给出两条重复项（`import.mjs:151-157`），仅观感问题。
11. **`store.mjs:261` 排序键**`${a.kind || a.kind}/${a.key}` 为笔误式表达式（等价 `${a.kind}/${a.key}`，无功能影响）。
12. `REDACT_DENY_KEYS` 全局含 `host/dev/ino/boot/instance/startTime`（`protocol/objects.mjs:54-60`），比 §3.4 的「按 kind 覆盖」更严；当前无合法同名字段，未来 kind 需注意。

---

## 13. 是否建议合并

**BLOCK**。必须修：**P0-1**（打包缺 `sync/`，已解包复现 CLI 无法启动）。强烈建议同轮修 **P1-1/P1-2/P1-3/P1-4**（都是几行改动：`files` 加 `sync`、`selftest` 传 `say:()=>{}`、`deviceId` 白名单校验一处复用、`export` 越界断言），并各补 1 条测试（H3 旧仓不被写、`selftest --json` 可解析、`PI_DEVICE_ID=../..` 被拒、恶意 `deviceId` 对象不落 outdir 外）。P2 可延后到里程碑 2 前处理（优先 P2-1、P2-3、P2-5）。

---

## 附录：复核脚本/夹具（均在 /tmp，可销毁重跑）

- 凭据+存面夹具：`/tmp/rv/fixture.sh`（`bash /tmp/rv/fixture.sh /tmp/rv/H1`），含 auth.json / wechat credentials / pi-hub token / mcp.json / trust.json / next / session / presence / session-history / handoff / pi-hub handoffs / sessions jsonl / subagent-artifacts / 9MB big.json / 2MB .sqlite / 0 字节 session
- taskboard 夹具：`node -e` 建 `board.db`（tasks/leases/task_deps + `locks_json` 内嵌 token）
- 旧仓夹具：`/tmp/rv/legacy.mjs`（`node /tmp/rv/legacy.mjs` → `/tmp/rv/H3/pi-relay`）
- 打包冒烟：`npm pack --workspaces --pack-destination /tmp/rv/pack --offline`；解包脚本见 §11
- 禁用键扫描：遍历 `objects/**/*.json` 递归比对 `banned = [pid, procstart, proc_start, ownerpid, bootid, boot, startticks, starttime, token, last_token, lasttoken, secret, password, frompid, dev, ino, instance, instanceid, tmux, bootsession, host]`（小写）
- 提醒 supervisor 复跑的命令：`npm test`、`node packages/pi-relay-cli/bin/pi-relay.mjs selftest`、`bash .pi/plans/pi-relay-sync-v1/gate.sh`、`gateplan check .pi/plans/pi-relay-sync-v1`、`npm run check:hardcode`、`npm pack --workspaces --offline`
