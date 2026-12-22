# pi-relay —— PC ⇄ elden 双机接力（本机侧部署包）

> **⚠️ 已弃用（2026-12-22）**：本仓是旧「脚本 + 数据混用」实现，已由 npm 包 `pi-relay-protocol` / `pi-relay-adapters` / `pi-relay-core` / `pi-relay-cli`（v0.2.0）取代。
> 新代码在 `~/worktrees/agent-extras/pi-relay`（分支 `agent-extras-p2/pi-relay`，tag `v0.2.0`）；本目录仅保留旧 timer 运行与旧数据只读回退，**下一批整理时淘汰**，不再加新功能。详见 [`DEPRECATED.md`](DEPRECATED.md)。

**契约与时间轴见 [`DESIGN.md`](DESIGN.md)（冻结）。** 本文件只讲本机（elden）怎么用。

## 已在 elden 侧装好什么

| 单元 | 时间 | 动作 |
| --- | --- | --- |
| `pi-relay-save.timer` | 每 10 分钟 | `save --auto`：注册表（含附属仓）+ hub live 会话 cwd 的脏仓 → 快照 `wip/<host>` 推 USTC；主线 FF 才推；写 `status/<host>.json` 与共享数据面（PC 侧为 `save --auto --publish`） |
| `pi-relay-night.timer` | 每天 23:00 | `harvest --publish`：ssh PC（USB 192.168.7.9 → 校园网 → Tailscale）→ 强推一次 `save` → rsync 会话原文/notes → 写 `~/relay/inbox/pc/<date>/{INDEX.md,summary.json}` |
| `pi-relay-night-take.timer` | 每天 23:30 | `take --limit 2`：读 summary，用本地 hub `POST /v1/handoff` 拉起对应项目会话（尊重 maxLive） |
| `pi-relay-close.timer` | 每天 06:00 | `close`：本机 save + 写 `notes/elden-<date>.md` + 发布 relay 仓（PC 开机后 `inbox` 读它） |

`Persistent=false`：elden 常开，错过就错过，不会在装机那一刻补跑夜间会话。

> 修过的坑：2026-12-16 00:00 relay 仓 7 个 loose object 变 0 字节（断电/并发写）→ 已用「删 0 字节 + `git fetch -f` + `reset --hard`」修复，`fsck --full` 干净；现在发布/拉取共用 `relay-git` 锁，`status` 会报 0 字节 object。

## 日常命令

```bash
cd ~/pi-relay
./bin/pi-relay status --probe         # 只读巡检：lane、hub 余量、对端 state、journal 尾巴
./bin/pi-relay save --auto            # 手动存一轮（定时器本来每 10 分钟跑）
./bin/pi-relay harvest --dry-run      # 探对端（PC 断电会报 peer-unreachable，正常）
./bin/pi-relay take --limit 2 --dry-run   # 看会拉起哪几个项目会话、brief 长什么样
./bin/pi-relay take --only pi-hub     # 只拉指定仓
./bin/pi-relay take --force           # 忽略 PI_RELAY_TAKE_WINDOW（timer 侧防补跑误触：23:00-06:00）
./bin/pi-relay close --dry-run        # 看 06:00 收盘会写什么接力条
./bin/pi-relay inbox                  # 读对端留了什么（PC 侧用得到）
./bin/pi-relay selftest               # 判据（假仓库 fixture，不联网）
```

## 附属仓约定（有子仓的项目怎么接）

只需在 `relay.tsv` 登记容器根仓（PC 用第 4 列 `pc_path` 覆盖路径），`save` 自动纳入**一层**附属 git 仓：

- 若项目根有 `.pi/relay-repos.tsv`：按清单 `name<TAB>相对路径[<TAB>pc 相对路径]` 展开（优先）；
- 否则自动发现根下一层含 `.git` 的子目录，跳过 `node_modules/build/dist/...` 噪声。
- 子仓命名 `<parent>/<child>`，save/status 各自出快照与条目；不需要改全局注册表。

```bash
# PC（通电后）：拉 relay 仓 + 重装 peer 单元（save --auto --publish）+ 立刻发布验收
cd ~/pi-relay && ./bin/pi-relay deploy-pc --wait-min 30      # 从 elden 跑；或 PC 本机：
cd ~/pi-relay && git pull --ff-only && ./bin/pi-relay install --role peer --enable && ./bin/pi-relay save --auto --publish
```

## 状态与落点

| 路径 | 内容 | 是否入库 |
| --- | --- | --- |
| `status/elden.json` · `status/pc.json` | 握手文件：每仓（含附属仓）WIP 快照数/主线是否被拒 | 是 |
| `next/<host>/<project>--<sessionId>.json` | 待续会话投影（每会话一文件，无 pid/procStart） | 是 |
| `sessions/<host>/<date>.md` | 会话索引（固定列，只索引不存 jsonl） | 是 |
| `notes/<host>-<date>.md` | 人可读接力条（`close` 自动写，agent 可追加） | 是 |
| `.state/journal-<host>.jsonl` | 每步一行（save/harvest/take/close/inbox） | 否 |
| `~/relay/inbox/pc/<date>/` | PC 会话原文 `sessions/`、PC notes、auto-next、must-do | 否 |

## 边界（本机侧）

- PC 侧怎么部署/怎么装单元**不在本仓范围**（PC 已有自己的 `wip(seal …)` 掉电封存与 boot 白名单）；
  本仓只在 elden 侧跑：定时保存、23:00 采集、23:30 拉起、06:00 收盘。
- `harvest` 只读 PC（`save --auto` + rsync），不改 PC 的单元、不碰它的 hub 配置。
- 改协议先改 `DESIGN.md`；改脚本后至少跑一次 `selftest`。
