#!/usr/bin/env bash
# pi-relay-sync-v1 gate —— 薄包装：三态口径来自共享 gatekit。
set -u
HERE=$(cd -- "$(dirname -- "$0")" && pwd)
REPO=$(git -C "$HERE" rev-parse --show-toplevel 2>/dev/null) || REPO=''
[ -n "$REPO" ] || REPO=$(cd -- "$HERE/../../.." && pwd)
ONLY=${1:-}
. "${GATEKIT:-$HOME/.pi/agent/bin/gatekit.sh}"
gk_init 'pi-relay-sync-v1 gate'

chk 'E1 surface: expected-paths.txt 列出的路径都在盘上' \
  bash "$HERE/legs/e1-surface.sh"
chk 'A1 protocol: 对象信封/KINDS/配置键测试' \
  bash "$HERE/legs/a1-protocol.sh"
chk 'B1 adapters: 6 adapter + 脱敏/过滤夹具测试' \
  bash "$HERE/legs/b1-adapters.sh"
chk 'C1 core-sync: 合并/冲突/幂等/降级测试' \
  bash "$HERE/legs/c1-core-sync.sh"
chk 'D1 cli: npm test + selftest + hardcode + doctor' \
  bash "$HERE/legs/d1-cli.sh"

finish
