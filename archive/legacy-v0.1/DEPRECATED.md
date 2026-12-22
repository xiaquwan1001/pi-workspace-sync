# DEPRECATED — 旧 pi-relay 仓（2026-12-22 标记）

本仓（代码 `bin/pi-relay` + 数据 `status/ next/ sessions/ notes/` + timer）**已弃用**，不再加新功能，留待下一批整理淘汰。

## 替代物

- npm 包（v0.2.0 已发布）：`pi-relay-protocol`、`pi-relay-adapters`、`pi-relay-core`、`pi-relay-cli`（唯一 bin `pi-relay`）。
- 新代码：`~/worktrees/agent-extras/pi-relay`，分支 `agent-extras-p2/pi-relay`，tag `v0.2.0`（远端 `origin` 同名分支/tag）。
- 设计/实施：`docs/pi-sync-design.md`、`docs/implementation-plan.md`；复核：`.pi/plans/pi-relay-sync-v1/evidence/REVIEW*.md`。
- 新对象同步数据仓：`~/.local/share/pi-relay/repo`（`[sync].repo_dir`，分支 `sync/v1`）；配置 `~/.config/pi-relay/config.toml`。

## 当前仍在本目录运行的东西（未动）

- `pi-relay-save.timer`（约每 10 分钟，`save --auto` 推旧 `main`）与 `pi-relay-inbox.timer`。
- 旧共享面 `~/pi-relay/{status,next,sessions,notes}`：新 CLI 的旧命令仍以只读/旧面方式读写，未迁移。

## 下一批整理淘汰清单（未执行）

1. 停用并移除 `pi-relay-save.timer` / `pi-relay-inbox.timer` 及其 service。
2. 把 `status/next/sessions/notes` 旧共享面归档或迁出，停止往旧 `main` 自动提交。
3. 源码独立成纯代码仓/分支（不再与数据同仓），或并入 `agent-extras`。
4. 删除本目录与旧 timer 残留；保留 `DEPRECATED.md` 结论进整理记录。
