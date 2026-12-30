# pi-workspace-sync

pi 工作状态同步（对象同步层）：把 `~/.pi/agent` 及周边运行态中 git 装不下的进度抽成类型对象，
按设备命名空间做离线增量同步，并在另一台设备上重建可用视图。它不是实时转发/接力工具——实时控制面归 pi-hub。

分发形态：**单一 git 仓 + 单一 npm 包 `pi-workspace-sync`**，CLI 名 `pws`（长别名 `pi-workspace-sync`）。
内部仍按职责分目录，但不再拆分子仓/子包。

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
pws status                                # 本机同步水位 + 数据仓各设备 object/manifest 计数 + 冲突清单（纯本地）
pws sync                                  # 跑 adapter → 对象 → 重建 views → git publish（可 --no-net/--pull-only/--push-only）
pws export / import / resolve / rebuild   # 对象同步层命令（import 只读镜像默认拒绝；rebuild 重算 views/冲突）
pws selftest                              # 本地夹具自检（无网络）
```

配置与数据分离：配置 `~/.config/pi-workspace-sync/config.toml`；数据仓 `~/.local/share/pi-workspace-sync/repo`（分支 `sync/v1`）；状态/锁/journal/冲突 `~/.local/state/pi-workspace-sync`；inbox `~/.cache/pi-workspace-sync/inbox`。
旧配置 `~/.config/pi-relay/config.toml` 与旧数据仓 `~/pi-relay` 仅作只读回退，不删不改。

对象键最长 200 个 UTF-16 码元，且经过 `encodeURIComponent` 编码、加上 `.json` 后的文件名不能超过 255 字节。无法落盘的键计入 `invalid`，不影响同批其他对象。

`pws resolve --pick local` 或 `--pick remote` 只裁决当前版本和冲突集合。设备提交新版本或租约到期后，重建会重新判断冲突；不能选取已过期的租约。

同一数据仓的所有写者须共用一个状态目录（`stateDir`）。`sync`、`rebuild`、`resolve` 及数据仓拉取和发布共用其中的 `sync.lock`；不同状态目录之间不互斥，升级时不要并行运行旧版。锁忙时 `resolve` 跳过且返回 0，不能仅凭退出码确认裁决已落盘；用 `resolve --list` 复核后重试。`status --pull` 此时只展示本地副本，JSON 标记 `pull.skipped` 和 `reason: "busy"`。

## 完整快照、删除语义与源契约

- 每个 adapter 的 `collect()` 结果带 `kindStatus`/`completeKinds`/`errors`，区分 `complete`（有效且完整）、`partial`（有效但被截断/有限制）、`missing`（源路径不存在）、`error`（权限/损坏/读取失败）与 `unsupported`（未知源 schema）。`toObjects()` 仍返回对象数组以兼容旧调用。
- 只有 `complete` 的 kind 才与本设备已提交的观测集合比较：本轮完整集合中消失的 key 会生成 `tombstone: true`、`rev.deleted: true`、`rev.baseHash` 指向旧版本的删除/失效对象并写入本设备命名空间；第二次无变化同步写入 0、不推进 manifest 水位。`partial`/`missing`/`error`/`unsupported` 只记可见错误，不推断删除、不覆盖旧对象，也不影响其它 adapter 产出。
- 合并层按既有策略消费 tombstone：LWW/or-set/append-only 取更新修订的 tombstone（view 标 `deleted: true`、`value: null`）；device-scoped 移除该设备旧条目；CAS 把 tombstone 作为终态删除修订参与冲突记录；租约 OR-Set+TTL 跳过失效声明，全为 tombstone 时清空 `declarations`/`owner`。空有效源集合（例如 next 目录存在但无标记）会删除旧视图对象；源目录/DB 根本不存在则保持旧对象不猜测删除。
- taskboard adapter 校验源 SQLite `PRAGMA user_version` 并声明支持范围（见 protocol 的 `TASKBOARD_SOURCE_SCHEMA`，当前 0–9，0 表示未写版本的旧库），同时核对已知表列；未知版本/未知列返回 `unsupported`/错误并保持 taskboard 旧对象不变（空表也不会触发整批删除）。租约按 `expires_at` 与构建时的 `now` 展示 `active`/`validity`（过期或缺失到期时间均不活跃）；同步层不回收、不写回任务板 DB。
- `sync --dry-run` 只报告拟写入/拟删除数量，不落 tombstone、不改 manifest 水位、不改 views；`sync --json` 输出包含 `errors`、`adapter_status`、`deleted`/`deleted_keys`。新增 `rev.deleted` 为可选兼容字段，v1 对象信封与旧对象读取不变。

## 验证

```bash
node --test test/*.test.mjs
node bin/pws.mjs selftest
node scripts/check-hardcode.mjs
```

本仓不保留 `package-lock.json`；唯一 npm 依赖是同生态零依赖库 `pi-session-jsonl`（`>=0.1.0`），
本地验证可把 sibling checkout 软链到 `node_modules/pi-session-jsonl`（`node_modules/` 已在 `.gitignore`）。

## 历史与归档

- `docs/pi-workspace-sync-design.md`：v2 改名与范围收敛设计；v3 起合并为单仓单包。
- `docs/pi-sync-design.md`、`docs/implementation-plan.md`：对象同步层 v1 设计与实施计划（历史设计稿，含当时旧仓审计数据）。
- 旧的四个子仓/四包（`pi-workspace-sync-{protocol,adapters,core,cli}`）已合并进本仓，旧远端仓仅作历史归档。
