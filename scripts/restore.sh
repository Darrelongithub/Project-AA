#!/usr/bin/env bash
set -euo pipefail

if ! command -v node >/dev/null 2>&1; then
  echo "restore: Node.js >=22.13 is required" >&2
  exit 1
fi
node -e 'const [major, minor] = process.versions.node.split(".").map(Number); if (major < 22 || (major === 22 && minor < 13)) { console.error(`restore: Node.js >=22.13 required; found ${process.versions.node}`); process.exit(1); }'
exec npm run restore -- "$@"
