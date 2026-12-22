# pi-relay 重构迁移说明

## 已做（2026-12-22 完成）

- 拆成四个独立 npm 包与四个独立 git 仓并排管理（容器仓布局同 pi-hub 套件）：
  - `pi-relay-protocol/`（零依赖 schema/校验/默认值）
  - `pi-relay-adapters/`（pi 存面只读适配层：7 adapter + 脱敏/扫描/SQLite）
  - `pi-relay-core/`（配置/锁/注册表/快照发布/共享数据/对象同步/命令）
  - `pi-relay-cli/`（唯一 bin `pi-relay`）
- 配置与数据/状态分离：
  - 配置：`~/.config/pi-relay/config.toml`（`--config`、`PI_RELAY_CONFIG` 可覆盖）；`registry.tsv` / `lanes.tsv` 同目录，旧数据仓回退。
  - 数据仓：默认 `~/.local/share/pi-relay/repo`（分支 `sync/v1`）。
  - 状态/锁/journal：`~/.local/state/pi-relay`；inbox：`~/.cache/pi-relay/inbox`。
- 去掉代码里的写死本机路径/用户名/IP/托管远端/systemd 绝对路径；`scripts/check-hardcode.mjs` 做零硬编码门禁。
- 旧 `PI_*` 环境变量经兼容映射继续生效；`hosts.<id>.aliases` 做主机名归一（`resolveHostId`）。
- `install` 仅生成/启用 systemd 单元，不写死入口路径（由配置 `schedule.entry` / 参数给出）。

## 旧内容清理（2026-12-22 完成）

- 停用并移除 `pi-relay-save.timer` / `pi-relay-inbox.timer` 及对应 service（备份在 `~/backups/pi-relay-cleanup-*`）。
- 旧共享面数据 `status/ next/ sessions/ notes/ bin/ relay.tsv lanes.tsv`（旧 `~/pi-relay` main 分支工作树）已从工作树移除；历史保留在旧 USTC `xqh/pi-relay` 仓与本地备份 tar.zst。
- 旧 `relay.tsv` / `lanes.tsv` 迁移到 `~/.config/pi-relay/registry.tsv` / `lanes.tsv`；`host-tools` 的 `pan-sync` 默认读新路径（保留旧路径回退）。
- 新对象同步数据仓与配置已用 `pi-relay init` 在本机初始化。

## 上线/部署（后续）

1. `pi-relay doctor --json` 核对配置来源；按需配置新对象数据仓 remote 与对端收割（SSH/take）参数。
2. 如需定时任务，在确认配置后用 `pi-relay install --role peer --enable` 生成新单元（入口指向 npm 安装的 `pi-relay`，不写死本机路径）。
3. 旧 `~/pi-relay` 兼容软链保留指向本容器仓。
