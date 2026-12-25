# pi-relay（项目级说明）

PC ⇄ elden 双机接力 + pi 进度同步套件。产品已拆成四个独立 git 仓并排放在本目录：
`pi-relay-protocol/`（契约包）、`pi-relay-adapters/`（只读适配层）、`pi-relay-core/`（核心/命令）、`pi-relay-cli/`（唯一 CLI）。
子仓各自独立 git 与远端；本目录是跨子仓容器仓，只放说明、设计/迁移文档、计划与证据。

- 仓布局与安装/验证命令见 `README.md`；迁移记录见 `MIGRATION.md`；验证走 `node --test pi-relay-core/test/*.test.mjs`、`node pi-relay-cli/bin/pi-relay.mjs selftest` 与 `node scripts/check-hardcode.mjs`。
- 四包内部依赖声明统一用 `latest`（不锁精确版本）；本仓与四个子仓都不保留 `package-lock.json`。
- 跨仓本地解析：兄弟仓路径（`../pi-relay-*`）+ 各包 `node_modules` 软链；测试命令从套件根执行。
- 零硬编码门禁：`node scripts/check-hardcode.mjs`（代码与包 README 不得写死本机用户/绝对 home/IP/托管远端）。
- 提交禁 `git add -A`：容器仓只跟踪说明/文档/计划/脚本，四个子仓目录在 `.gitignore` 中。
- 旧 `~/pi-relay` 单文件部署包、旧 `status/next/sessions/notes` 数据面与 `pi-relay-save.timer`/`pi-relay-inbox.timer` 已于 2026-12-22 清理；旧代码/数据只在旧 USTC `xqh/pi-relay` 历史与 `~/backups/pi-relay-cleanup-*` 备份中。
- 配置：`~/.config/pi-relay/{config.toml,registry.tsv,lanes.tsv}`；对象同步数据仓：`~/.local/share/pi-relay/repo`（`sync/v1`）。
