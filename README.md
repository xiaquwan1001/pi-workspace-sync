# pi-workspace-sync（套件根 · 四仓解耦）

pi 工作状态同步（对象同步层）：把 `~/.pi/agent` 及周边运行态中 git 装不下的进度抽成类型对象，
按设备命名空间做离线增量同步，并在另一台设备上重建可用视图。它不是实时转发/接力工具——实时控制面归 pi-hub。
产品拆成**四个独立 git 仓**并排放置；本目录是跨子仓容器仓，只放说明、设计/迁移文档、计划与验收证据，不装产品、不做发布。

分发形态：**npm 四包**（`pi-workspace-sync-protocol` / `pi-workspace-sync-adapters` / `pi-workspace-sync-core` / `pi-workspace-sync-cli`，CLI 名 `pws` + 长别名 `pi-workspace-sync`）。

## 仓布局

| 当前目录（独立 git 仓） | 角色 | 入口 / 发布 |
|---|---|---|
| `pi-workspace-sync-protocol/` | 零依赖契约包：配置/对象/状态 schema 与校验 | npm `pi-workspace-sync-protocol` |
| `pi-workspace-sync-adapters/` | pi 存储面只读适配层（7 adapter + 脱敏 + 只读扫描/SQLite） | npm `pi-workspace-sync-adapters` |
| `pi-workspace-sync-core/` | 核心逻辑：配置/锁/对象同步引擎/发布/命令实现 | npm `pi-workspace-sync-core` |
| `pi-workspace-sync-cli/` | 唯一 CLI 入口 | npm `pi-workspace-sync-cli`（bin `pws` / `pi-workspace-sync`） |

## 安装与使用

```bash
npm i -g pi-workspace-sync-cli@latest     # 自动带上 core / adapters / protocol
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

## 源码仓验证

```bash
# 并排兄弟仓解析：各包 node_modules 指向兄弟仓（本地开发一次性建立；指向兄弟仓 `pi-workspace-sync-*`）
mkdir -p pi-workspace-sync-adapters/node_modules pi-workspace-sync-core/node_modules pi-workspace-sync-cli/node_modules
ln -sfn ../../pi-workspace-sync-protocol pi-workspace-sync-adapters/node_modules/pi-workspace-sync-protocol
ln -sfn ../../pi-workspace-sync-protocol pi-workspace-sync-core/node_modules/pi-workspace-sync-protocol
ln -sfn ../../pi-workspace-sync-adapters pi-workspace-sync-core/node_modules/pi-workspace-sync-adapters
ln -sfn ../../pi-workspace-sync-core     pi-workspace-sync-cli/node_modules/pi-workspace-sync-core
ln -sfn ../../pi-workspace-sync-protocol pi-workspace-sync-cli/node_modules/pi-workspace-sync-protocol
node --test pi-workspace-sync-core/test/*.test.mjs
node pi-workspace-sync-cli/bin/pws.mjs selftest
node scripts/check-hardcode.mjs
```

四包的内部依赖均声明 `latest`（不锁精确版本，本仓不保留 `package-lock.json`）；发布顺序固定为
protocol → adapters → core → cli。

## 历史与归档

- `docs/pi-workspace-sync-design.md`：v2 改名与范围收敛设计（唯一真源，含用户目录/远端重命名清单 §7）。
- `docs/pi-sync-design.md`、`docs/implementation-plan.md`：对象同步层 v1 设计与实施计划（历史设计稿，含当时旧仓审计数据）。
- `MIGRATION.md`：旧单仓部署包 → npm 四包 + 四仓解耦 → v2 改名与范围收敛的迁移记录。
