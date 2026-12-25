# pi-workspace-sync（项目级说明）

pi 工作状态同步（对象同步层）：把 `~/.pi/agent` 及周边运行态抽成类型对象做离线增量同步，不是实时转发/接力工具（实时控制面归 pi-hub）。产品已拆成四个独立 git 仓并排放在本目录：
`pi-workspace-sync-protocol/`（契约包）、`pi-workspace-sync-adapters/`（只读适配层）、`pi-workspace-sync-core/`（核心/命令）、`pi-workspace-sync-cli/`（唯一 CLI）；v2 起 npm 包名为 `pi-workspace-sync-{protocol,adapters,core,cli}`、CLI bin 为 `pws`。
子仓各自独立 git 与远端；本目录是跨子仓容器仓，只放说明、设计/迁移文档、计划与证据。

- 仓布局与安装/验证命令见 `README.md`；迁移记录见 `MIGRATION.md`；设计真源见 `docs/pi-workspace-sync-design.md`；验证走 `node --test pi-workspace-sync-core/test/*.test.mjs`、`node pi-workspace-sync-cli/bin/pws.mjs selftest` 与 `node scripts/check-hardcode.mjs`。
- 四包内部依赖声明统一用 `latest`（不锁精确版本）；本仓与四个子仓都不保留 `package-lock.json`。
- 跨仓本地解析：兄弟仓路径（`../pi-workspace-sync-*`）+ 各包 `node_modules` 软链；测试命令从套件根执行。
- 零硬编码门禁：`node scripts/check-hardcode.mjs`（按各包 `package.json` 的 `name` 前缀自动发现目标目录；代码与包 README 不得写死本机用户/绝对 home/IP/托管远端）。
- 提交禁 `git add -A`：容器仓只跟踪说明/文档/计划/脚本，四个子仓目录在 `.gitignore` 中。
- 旧 `~/pi-relay` 单文件部署包、旧 `status/next/sessions/notes` 数据面与 `pi-relay-save.timer`/`pi-relay-inbox.timer` 已于 2026-12-22 清理；旧代码/数据只在旧 USTC `xqh/pi-relay` 历史中；本机旧 `~/.config/pi-relay`、`~/.local/share/pi-relay`、`~/.local/state/pi-relay`、`~/.cache/pi-relay` 已清理。
- 配置：`~/.config/pi-workspace-sync/config.toml`（旧 `~/.config/pi-relay/config.toml` 只读回退）；数据仓：`~/.local/share/pi-workspace-sync/repo`（`sync/v1`）；旧 `~/pi-relay` 只读回退。
