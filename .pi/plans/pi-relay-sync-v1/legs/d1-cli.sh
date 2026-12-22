#!/usr/bin/env bash
set -u
ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../../.." && pwd)
cd "$ROOT" || exit 1
node --test pi-relay-core/test/*.test.mjs || exit 1
node pi-relay-cli/bin/pi-relay.mjs selftest || exit 1
node scripts/check-hardcode.mjs || exit 1
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
HOME="$TMP" node pi-relay-cli/bin/pi-relay.mjs init --json > "$TMP/init.json" || exit 1
HOME="$TMP" node pi-relay-cli/bin/pi-relay.mjs doctor --json > "$TMP/doctor.json" || exit 1
node -e 'const fs=require("fs");const j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));if(!j.ok)process.exit(1);const id=j.device&&j.device.id;if(!id||!/^[0-9a-f-]{36}$/i.test(id)){console.error("bad device.id",id);process.exit(1)}' "$TMP/doctor.json"
