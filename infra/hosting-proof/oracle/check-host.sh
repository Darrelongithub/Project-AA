#!/usr/bin/env bash
# Owner-run on the target after install. Read-only checks plus synthetic proof.
set -euo pipefail
REPO_DIR=${1:-/opt/ars/app}
BASE=/opt/ars
cd "$REPO_DIR"
cat /etc/os-release
id -un
"$BASE/node/bin/node" -v
PATH="$BASE/node/bin:$PATH" "$BASE/node/bin/npm" -v
rclone version
uname -m
nproc
free -h
df -h "$BASE" /tmp
systemd-analyze verify /etc/systemd/system/ars.service /etc/systemd/system/ars-backup.service /etc/systemd/system/ars-backup-failure-email.service /etc/systemd/system/ars-backup.timer /etc/systemd/system/ars-retain.service /etc/systemd/system/ars-retain.timer
"$BASE/node/bin/node" infra/hosting-proof/proof.cjs all
