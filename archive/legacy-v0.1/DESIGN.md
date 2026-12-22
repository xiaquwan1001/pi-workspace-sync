# 双机接力方案（PC ⇄ elden）—— 契约冻结版

> 定位：PC 每天 23:30/24:00 断电、06:00 通电自动开机并拉起 hub 与注册项目 agent；elden（本平板）常开，白天做轻量任务。
> **范围：只部署/改 elden 侧**（PC 侧既有机制不动；`deploy-pc` 子命令留着但不用）。
> 本仓是**唯一机械入口** `bin/pi-relay` + **唯一通信契约**（本文）。协议改动必须先改本文再改脚本。

## 0. 一句话

**代码进度走 USTC GitLab（权威中转），自由文本走 `notes/`，会话原文走 USB/ssh rsync，
调度复用 pi-hub 的 `POST /v1/handoff` 与 boot 白名单。** GitHub 是尽力而为，不是通路。

**没有 USB/网络也能跑**：PC 断电前每 10 分钟已经推过一轮，最多丢 10 分钟未提交改动；
harvest 拿不到 PC 就记 `error=peer-unreachable`，take 只用 git 里已有的进度。

## 2. 通道分工（为什么不都塞进 git）

| 内容 | 通道 | 理由 |
| --- | --- | --- |
| 已提交代码 | `git push ustc <branch>`（FF 才推） | 唯一权威中转，两端都通；GitHub 从 elden 经常不可达 |
| 未提交改动 | 快照提交到 `wip/<host>` 分支（临时 index + `commit-tree`，**不碰工作区/index**） | agent 随时在跑，不能用 stash/commit 打扰它；断电最多丢 10 分钟 |
| 人类可读交接 | `notes/<host>-<YYYY-MM-DD>.md`（入库） | 自由文本只有它需要跨机传递；`inbox` 读它 |
| 机读状态 | `status/<host>.json`（入库，每次 save 覆写） | 对端不用逐仓联网即可知道「哪个仓有 +N 快照、主线是否被拒」 |
| 会话原文 / auto-next marker / must-do | `~/relay/inbox/<peer>/<date>/`（**不入库**） | 体积大且含隐私；rsync 走 USB 时是纯本地速度 |
| 拉起会话 | `POST /v1/handoff`（本地 hub） | 复用 hub 已有的建会话+投 kickoff+幂等（10 min 内同 brief 不重复建） |

## 2.1 附属仓（容器仓 + 子仓）与共享数据面

**附属仓（项目无关，登记根仓即自动纳入）**：`relay.tsv` 只需登记容器根仓，`save` 会把它展开成
「根仓 + 一层附属 git 仓」逐个快照/推送/写 status：

1. 项目内清单 `<root>/.pi/relay-repos.tsv`（存在时以此为准）：每行
   `name<TAB>相对根仓的路径[<TAB>pc 侧相对路径]`（`~` 开头按本机 `$HOME` 解析，空行/`#` 忽略）。
2. 没有清单时自动发现：根仓下**一层**含 `.git` 的子目录；跳过隐藏目录及
   `node_modules/ build/ dist/ out/ target/ vendor/ .venv/ venv/ __pycache__/ .cache/ sessions/ worktrees/` 等噪声。
3. 附属仓命名 `<parent>/<child>`，status 里多 `parent`/`attached:true` 字段；
   路径两端都相对根仓解析，不需要为每个项目改全局 `relay.tsv`。
   pi-hub 容器仓的四个子仓（`pi-hub-server/protocol/web/android`）由自动发现纳入。
4. `--repo <root>` 也会展开它的附属仓；hub live 会话 cwd 落在子仓时按 toplevel 去重。

## 3. 分支与推送约定（硬线）

1. 快照分支固定 **`wip/<host>`**（`elden` / `pc`），链条式追加，**永不 force push**（除非 `--force-with-lease` 兜底一次）。
2. 主线（当前分支）**只在能 fast-forward 时**推 `ustc`；被对端抢先 → `mainline.blocked=true`，写进 summary/INDEX，
   **由 agent 决定 cherry-pick 还是手工重做**，脚本不自动 merge。
3. 不推 GitHub（`PI_RELAY_GITHUB=1` 才推）；不推 tag；不推 `wip/*` 以外的新分支。
4. 大于 `PI_RELAY_MAX_FILE_MB`（默认 20 MB）的工作区文件**不进快照**，列在 `wip.skipped_big`。
5. 单写者：`save`/`harvest`/`take`/`close` 各自 flock；同一时刻只会有一个在跑。

## 4. 状态机与判据（可机检）

```
saved(≤10min)  →  harvested(23:00, lane=<usb|campus|tailscale|none>)
               →  taken(23:30, hub session id)  →  closed(06:00, 发布 relay 仓)
               →  resumed(PC 06:08 inbox 注入 must-do)
```

- 每步在 `~/.pi/relay/.state/journal-<host>.jsonl` 落一行（JSONL，`event=save|harvest|take|close|inbox`）。
- `status/<host>.json` 是**握手文件**：`{version,host,at,reason,repos[],hub{}}`；`repos[].wip.snapshots_ahead` 是「对端还有多少没接」的唯一数字。
- 绿判据：`pi-relay status --probe` 里 lane `up`；`take` 输出 `OK <repo> → <sessionId>`；`close` 输出 `发布：ok`。

## 5. 通信约定（两端 agent 都要守）

1. **接活先看接力条**：`pi-relay inbox`（PC 上开机自动注入 must-do）；
   PC agent 拿到 must-do 后第一件事是 `git fetch ustc -q && git log --stat -n 3 wip/elden`。
2. **收工先存**：改完 → `pi-relay save --repo .`；如果这一批是留给对端的，再写
   `~/pi-relay/notes/<host>-<date>.md`（模板见 §6）并 `pi-relay save --publish`。
3. **不跨机抢主线**：主线被拒（blocked）时不要 force push，也不要在 relay 层自动 merge；按 diff 手工处理。
4. **不把会话文件塞进 git**；要引用就写路径（`~/relay/inbox/pc/<date>/sessions/`），对端拿得到。
5. **拉起的夜间会话只做本仓**：一次 handoff 一个仓，brief 里已写清边界（不 push GitHub、不 force、只动本仓）。
6. 断电/断网是常态，**任何一步失败都只降级不阻塞**：`harvest` 失败 → take 只用 git；`take` 满额 → 只拉前 N 个并打印 SKIP。


## 7. 本机侧部署（已完成）

```bash
cd ~/pi-relay && ./bin/pi-relay selftest          # 16 项判据全绿才继续
./bin/pi-relay install --role primary --enable     # 自动保存 + 23:00 harvest + 23:30 take + 06:00 close
./bin/pi-relay status --probe                      # lane、hub 余量、对端 state、journal 尾巴
```

PC 侧不归本仓管：它已有的 `wip(seal …)` 掉电封存与 boot 白名单照旧，`harvest` 只是经 ssh 读它、`inbox` 只是被它读。

## 8. 已知边界（刻意不做）

- **不接管 PC 的 boot 白名单**（`~/.config/pi-hub/boot-sessions.json` 是 PC 侧既有资产）；本方案只经
  `must-do` 注入给它喂内容，不改它的条目。
- 不自动 merge/cherry-pick 对端分支；不做双向实时同步（那会把 agent 的中间态互相踩坏）。
- 不传 `~/repos/ustc` 那 5.6 GB 镜像（可随时 `glab` 重克隆）。
- 休眠/内存快照不参与：PC 是**断电**不是正常关机，所以靠 10 分钟心跳而不是 shutdown hook。
