# Changelog

版本号与 `package.json` 同步；发布点对应 git tag `v<version>`。四包时代（`pi-workspace-sync-*@0.3.x`）的迁移说明见 `docs/` 与本仓历史提交。

## 0.8.0 — 2027-01-02

- **升级前暂停自动同步并核对[同设备恢复](README.md#同设备恢复)**。新增独立的设备基线，防止旧副本重新上线时覆盖新值或复活已删除对象。旧数据仓没有可信基线时只允许只读追赶或停写；出现 `device-baseline` 时须人工核对，不能自动重试解除。

## 0.7.0 — 2027-01-02

- **升级前确认 Node 启用了 `node:sqlite`**。任务板改为一次只读快照，不再回退外部 `sqlite3`，避免并发写入时任务和租约来自不同版本。采集不完整时文本模式给出提示，旧对象不会因读取失败而删除。见[源契约](README.md#完整快照删除语义与源契约)。
- [定时模板](README.md#安装与使用)只调用 `sync`，不再提前按 Git 跟踪分支重复拉取。旧单元和 `pullself` 命令仍可用。
- 同步与发布共用有界 Git 推送重试；永久拒绝不重试。只在 rebase 缺少提交者身份时补齐，识别远程分支缺失不再受 Git 语言影响。

## 0.6.0 — 2027-01-02

- **旧脚本须迁移**：移除 18 个失效的 Relay 选项；未知长选项和多余位置参数在执行前返回 2。`--no-pull` 没有等价替换；`--no-net` 同时禁用拉取和推送。
- v1 本机镜像只可预览导入，清单不再声明支持写回。旧调度配置仅作弃用诊断；服务目录从 `paths.unitDir` 读取。见[迁移说明](README.md#安装与使用)。

## 0.5.2 — 2026-12-31

- 同步/发布只提交本设备已知 kind 的对象和两个水位文件，行为按固定 kind/校验后的 deviceId 构造范围，清理空对象也只限本设备；首次提交与后续提交都保留他机路径、旧 `views/` 及本机原有暂存。
- 检查暂存区、未结束的 Git 操作与符号链接：本机路径已有暂存、或暂存与远端更新需要合并时明确中止，不自动 stash；新增失败时不留本次 intent-to-add 的回归用例。

## 0.5.1 — 2026-12-31

- 只读支持任务板 schema v11（`tasks.model`），并继续兼容 v10/v9 及旧库；v10 回调发件箱仍不采集。

## 0.5.0 — 2026-12-31

- 只读支持任务板 v10，忽略回调发件箱。未知版本、未知列或缺键列不据此推断删除。
- 只有完整快照才生成删除记录；派生视图留在本机，远端拉取失败时中止同步。

- **破坏性**：移除 `src/core/util.mjs` 中无调用方的死代码 `clip` / `mdCell` / `textOfContent`；`core.util` 命名空间导出随之变窄。在用版本为 `src/adapters/lib/scan.mjs` 的 `clipText` / `mdCell` 与 `pi-session-jsonl#textOfContent`，语义保持不变。

## 0.4.3 — 2026-12-29

- 同一状态目录内统一数据仓写锁，避免旧快照重建覆盖人工裁决；同步、重建、裁决、拉取与发布共用该锁。
- 锁忙时 `status --pull` 继续只读显示并标明跳过原因。不同状态目录不互斥。

## 0.4.2 — 2026-12-28

- 防止同步水位倒退：恢复旧副本后再同步以 pull 得到的同设备水位为准，不回退 manifest 与 epoch。
- 历史裁决不再复用：`resolve --pick` 只对裁决时的版本集合生效，未选设备更新或租约到期后 `rebuild` 重新判定冲突；已过期的租约不能被选取。
- 对象键边界：按 `encodeURIComponent` 后的文件名字节数判定 200 码元 / 255 字节上限，超限键单独计 `invalid` 而不中断整批；含 `.tmp-` 的合法设备名/键不再被误当原子写残片丢弃。
- `rebuild --kind` 不再让目录与信封 kind 不符的对象写出其他类型视图；冲突统计不依赖 `stateDir`，同一冲突重建不刷新创建时间或重写文件。
- `resolve local` 在多个设备给出相同值时保留选中的设备身份；`updatedAt` 按时刻而非时区字符串排序。
- CLI：`--version`/usage 显示包版本（此前误显协议版本）；`pws --help` 退出 `0`，无命令退出 `2`。

## 0.4.1 — 2026-12-28

- 只读会话解析迁移到同生态零依赖库 `pi-session-jsonl`（`>=0.1.0`，本仓唯一 npm 依赖），`session-index` 与 `scan` 复用共享解析实现。
- 本地验证可把 sibling checkout 软链到 `node_modules/pi-session-jsonl`；本仓仍不保留 `package-lock.json`。

## 0.4.0 — 2026-12-25

- 合并四仓四包（`pi-workspace-sync-{protocol,adapters,core,cli}@0.3.x`）为单仓单包 `pi-workspace-sync`，CLI 主名为 `pws`（长别名 `pi-workspace-sync`），入口 `bin/pws.mjs`。
- 目录按职责分为 `src/protocol/`、`src/adapters/`、`src/core/`、`bin/`、`test/`、`docs/`、`scripts/`；对象同步层仍为离线增量模型，实时控制面不属本仓。
