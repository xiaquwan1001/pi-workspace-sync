# pi-relay（套件根 · 四仓解耦）

PC ⇄ elden 双机接力 + pi 进度同步工具套件。产品拆成**四个独立 git 仓**并排放置；本目录是跨子仓容器仓，
只放说明、设计/迁移文档、计划与验收证据，不装产品、不做发布。

分发形态：**npm 四包**（`pi-relay-protocol` / `pi-relay-adapters` / `pi-relay-core` / `pi-relay-cli`，CLI 名 `pi-relay`）。

## 仓布局

| 目录（独立 git 仓） | 角色 | 入口 / 发布 |
|---|---|---|
| `pi-relay-protocol/` | 零依赖契约包：配置/状态/journal/summary schema 与校验 | npm `pi-relay-protocol` |
| `pi-relay-adapters/` | pi 存储面只读适配层（7 adapter + 脱敏 + 只读扫描/SQLite） | npm `pi-relay-adapters` |
| `pi-relay-core/` | 核心逻辑：配置/注册表/通道/锁/快照发布/共享数据面/对象同步引擎/命令实现 | npm `pi-relay-core` |
| `pi-relay-cli/` | 唯一 CLI 入口 | npm `pi-relay-cli`（bin `pi-relay`） |

## 安装与使用

```bash
npm i -g pi-relay-cli@latest     # 自动带上 core / adapters / protocol
pi-relay --help
pi-relay init                    # 生成 ~/.config/pi-relay/config.toml + 注册表/通道模板（不联网）
pi-relay doctor --json           # 打印有效配置、来源与体检项
pi-relay status --probe          # 本机/对端状态与 hub 容量
pi-relay save --auto --publish   # 快照登记仓脏工作区并推 wip/<host>
pi-relay harvest --publish       # 从对端拉摘要/会话/notes
pi-relay take --limit 2          # 按摘要经 hub handoff 拉起对端接力会话
pi-relay close                   # 本机 save + 写 notes/<host>-<date>.md + publish
pi-relay inbox                   # 读取对端接力摘要
pi-relay sync / export / import / resolve   # 对象同步层（v1 只读镜像）
pi-relay install --dry-run       # 生成 systemd timer 单元
pi-relay selftest                # 本地夹具自检（无网络）
```

配置与数据分离：配置 `~/.config/pi-relay/config.toml`（`registry.tsv`/`lanes.tsv` 同目录）；数据仓 `~/.local/share/pi-relay/repo`（分支 `sync/v1`）；状态/锁/journal `~/.local/state/pi-relay`；inbox `~/.cache/pi-relay/inbox`。

## 源码仓验证

```bash
# 并排兄弟仓解析：各包 node_modules 指向兄弟仓（本地开发一次性建立）
mkdir -p pi-relay-adapters/node_modules pi-relay-core/node_modules pi-relay-cli/node_modules
ln -sfn ../../pi-relay-protocol pi-relay-adapters/node_modules/pi-relay-protocol
ln -sfn ../../pi-relay-protocol pi-relay-core/node_modules/pi-relay-protocol
ln -sfn ../../pi-relay-adapters pi-relay-core/node_modules/pi-relay-adapters
ln -sfn ../../pi-relay-core     pi-relay-cli/node_modules/pi-relay-core
ln -sfn ../../pi-relay-protocol pi-relay-cli/node_modules/pi-relay-protocol
node --test pi-relay-core/test/*.test.mjs
node pi-relay-cli/bin/pi-relay.mjs selftest
node scripts/check-hardcode.mjs
```

四包的内部依赖均声明 `latest`（不锁精确版本，本仓不保留 `package-lock.json`）；发布顺序固定为
protocol → adapters → core → cli。

## 历史与归档

- `docs/pi-sync-design.md`、`docs/implementation-plan.md`：对象同步层 v1 设计与实施计划（历史设计稿，含当时 `~/pi-relay` 旧仓审计数据）。
- `MIGRATION.md`：旧单仓部署包 → npm 四包 + 四仓解耦的迁移记录与已完成状态。
