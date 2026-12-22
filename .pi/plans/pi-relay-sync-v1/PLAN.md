# pi-relay-sync-v1 PLAN —— 对象同步层 v1（npm 包形态，pi 特化分布式进度同步）

**最后核实**：2026-12-22｜**状态**：active
**BASE** = `d36ba84`（设计文档已提交）｜**扁平**：1 层（lane 直接列在下面）

设计真源：`docs/implementation-plan.md`（D1–D7 已拍板）。

## 本轮目标

| 项 | 本轮 | 判据（腿） |
|---|---|---|
| ① 对象信封/KINDS/配置键（protocol） | 做 | A1 |
| ② 6 个 pi 存面 adapter + 脱敏/过滤（adapters） | 做 | B1 |
| ③ sync 引擎 + 合并/冲突/幂等/降级（core） | 做 | C1 |
| ④ CLI 接线 + doctor/status/init + 硬编码门（cli） | 做 | D1 |
| ⑤ 写面完整 + 旧测回归 | 做 | E1 |

## lane 表（文件互斥）

| lane | 范围（只改这些） | 边界（只许改这些） | 做什么 | 验收 |
|---|---|---|---|---|
| **A** | `packages/pi-relay-protocol/**`、`packages/pi-relay-core/test/object-schema.test.mjs` | 不改 core/cli/adapters 源码 | 对象信封校验/canonical hash/KINDS/EXIT.DEGRADED/配置键/env/device 归一 | `node --test packages/pi-relay-core/test/object-schema.test.mjs`（A1） |
| **B** | `packages/pi-relay-adapters/**`、`packages/pi-relay-core/test/adapters.test.mjs` | 不改 protocol/core/cli 源码 | 6 个 adapter + redact + 只读 SQLite + 尾读 + 夹具 | `node --test packages/pi-relay-core/test/adapters.test.mjs`（B1） |
| **C** | `packages/pi-relay-core/sync/**`、`packages/pi-relay-core/commands/{sync,export,import,resolve}.mjs`、`packages/pi-relay-core/config.mjs`、`packages/pi-relay-core/selftest.mjs`、`packages/pi-relay-core/index.mjs`、`packages/pi-relay-core/test/sync-merge.test.mjs` | 不改 cli/protocol/adapters/status-doctor-init | store/manifest/merge/views/engine + 4 命令 + config 新段 | `node --test packages/pi-relay-core/test/sync-merge.test.mjs`（C1） |
| **D** | `packages/pi-relay-cli/**`、`packages/pi-relay-core/commands/{status,doctor,init,install}.mjs`、`scripts/check-hardcode.mjs`、root `package.json`、`package-lock.json`、`packages/pi-relay-core/package.json` | 不改 protocol/adapters/sync 引擎源码 | CLI 参数/接线/usage、status/doctor/init 扩展、硬编码门覆盖新包、依赖接线 | `npm test && npm run selftest && npm run check:hardcode`（D1） |

## 硬约束

- 腿一律 `legs/<域><n>-<名>.sh` 一个文件，不在 `gate.sh` 里内联长脚本。
- 不自抄 PASS/FAIL 计数：`gate.sh` 只 `source` `~/.pi/agent/bin/gatekit.sh`。
- 写面已声明在 `expected-paths.txt`；不碰别的 lane 的文件。
- 不修改 `~/pi-relay` 活仓、不跑 `install --enable`、不联网、不 git push。
- 不加硬编码（`/home/`、用户名、IP、`git.ustc.edu.cn`）。

## 验收

1. `bash .pi/plans/pi-relay-sync-v1/gate.sh` 汇总 PASS>0 且 FAIL=0。
2. `gateplan check .pi/plans/pi-relay-sync-v1` 无 FAIL（拼写以实际 slug 为准）。
3. reviewer 独立重跑 G1–G11 门禁。
