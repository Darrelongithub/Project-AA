#!/usr/bin/env bash
# Synthetic-only local proof. Does not deploy or call a real integration.
set -euo pipefail
cd "$(dirname "$0")/../.."
if [[ ${1:-} == --skip-build ]]; then shift; else
  npm run typecheck
  npm run build
fi
node infra/hosting-proof/proof.cjs "${1:-all}"
