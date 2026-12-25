# pi-relay → pi-workspace-sync 迁移说明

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

## v2 改名与范围收敛（2026-12-25）

> 设计真源：`docs/pi-workspace-sync-design.md`（用户目录/远端重命名清单见其 §7）。

- 产品名：`pi-relay` → **pi-workspace-sync**（定位：pi 工作状态同步 / 对象同步层；实时控制面归 pi-hub）。
- npm 四包：`pi-workspace-sync-{protocol,adapters,core}@0.3.0` + `pi-workspace-sync-cli@0.3.1`（修 npm 软链调用入口识别）；CLI bin：`pws`（主）+ `pi-workspace-sync`（长别名），入口 `bin/pws.mjs`。
- 配置/路径：配置 `~/.config/pi-workspace-sync/config.toml`；数据仓 `~/.local/share/pi-workspace-sync/repo`；状态 `~/.local/state/pi-workspace-sync`；缓存 `~/.cache/pi-workspace-sync`。旧配置 `~/.config/pi-relay/config.toml` 与旧数据仓 `~/pi-relay` 仅只读回退（`doctor` 给迁移提示）。
- 环境变量：`PWS_*` 为正式映射；旧 `PI_RELAY_*` / `PI_SYNC_*` 经 `LEGACY_ENV_MAP` 只读兼容，`PWS_*` 优先。
- 对象 schema：`pi-workspace-sync/v1`（旧 schema 对象在 `validateObject` 拒收、`readAllObjects` 跳过并在 `doctor` 告警）。
- 命令面（v2）：`init / doctor / status / sync / export / import / resolve / rebuild / selftest / pullself`；移除 `save / harvest / take / close / inbox / install` 及 `lanes.mjs` / `hub.mjs` / `shared-data.mjs` / `registry.mjs`。
- `status` 改为纯本地离线状态（本机 manifest 水位 + 数据仓各设备 object/manifest 计数 + 冲突清单，`--pull` 可选拉仓）；新增 `rebuild` 重建 views/冲突；`init --install --dry-run` 打印 `pws-*.timer` 单元。
- 零硬编码门禁按各包 `package.json` 的 `name` 前缀 `pi-workspace-sync-` 自动发现目录，目录重命名前后均可跑。
- 仓目录/软链/GitHub 仓名已对齐 `pi-workspace-sync-*`；本机旧 `pi-relay` 配置/数据/缓存目录已清理；npm 已发布 `pi-workspace-sync-{protocol,adapters,core}@0.3.0` 与 `pi-workspace-sync-cli@0.3.1`（顺序 protocol→adapters→core→cli）。

