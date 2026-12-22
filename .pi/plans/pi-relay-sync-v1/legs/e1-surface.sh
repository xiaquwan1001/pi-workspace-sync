#!/usr/bin/env bash
set -u
ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../../.." && pwd)
missing=0
while IFS= read -r p; do
  case "$p" in ''|\#*) continue;; esac
  [ -e "$ROOT/$p" ] || { echo "missing: $p"; missing=1; }
done < "$ROOT/.pi/plans/pi-relay-sync-v1/expected-paths.txt"
exit "$missing"
