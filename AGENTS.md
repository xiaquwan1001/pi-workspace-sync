# pi-workspace-sync（项目级说明）

pi 工作状态同步（对象同步层）：把 `~/.pi/agent` 及周边运行态抽成类型对象做离线增量同步，不是实时转发/接力工具（实时控制面归 pi-hub）。

- 单仓单包：本仓是唯一 git 仓，npm 包名 `pi-workspace-sync`，CLI bin 为 `pws`（别名 `pi-workspace-sync`）；不再拆分子仓/子 npm 包。
- 目录：`src/protocol/`（契约）、`src/adapters/`（只读适配层）、`src/core/`（核心/命令）、`bin/pws.mjs`（CLI）、`test/`、`docs/`、`scripts/`。
- 仓布局与安装/验证命令见 `README.md`；设计真源见 `docs/pi-workspace-sync-design.md`；验证走 `node --test test/*.test.mjs`、`node bin/pws.mjs selftest` 与 `node scripts/check-hardcode.mjs`。
- 不保留 `package-lock.json`；唯一 npm 依赖为同生态零依赖库 `pi-session-jsonl`（宽松范围 `>=0.1.0`）。
- 零硬编码门禁：`node scripts/check-hardcode.mjs`（扫描 `bin/`、`src/`、`index.mjs`、`package.json`、`README.md`；代码与 README 不得写死本机用户/绝对 home/IP/托管远端）。
- 提交禁 `git add -A`。
- 配置：`~/.config/pi-workspace-sync/config.toml`（旧 `~/.config/pi-relay/config.toml` 只读回退）；数据仓：`~/.local/share/pi-workspace-sync/repo`（`sync/v1`）
