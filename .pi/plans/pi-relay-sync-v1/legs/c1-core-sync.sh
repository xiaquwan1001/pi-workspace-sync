#!/usr/bin/env bash
set -u
ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../../.." && pwd)
cd "$ROOT" || exit 1
node --test pi-relay-core/test/sync-merge.test.mjs
