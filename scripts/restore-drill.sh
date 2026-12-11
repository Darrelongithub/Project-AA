#!/usr/bin/env bash
# Isolated restore drill.
#
# Proves a real backup can actually come back — into a throwaway copy, on a
# loopback port, with RESTORE_DRILL=1 so the process CANNOT send email or
# initiate billing (outbound mail is recorded only; the billing sweep, checkout
# and the Paystack webhook are disabled) — then shuts it down and removes the
# copy.
#
#   BACKUP_ENCRYPTION_KEY=… SECRETS_ENCRYPTION_KEY=… scripts/restore-drill.sh ./backups/email-sorter-<stamp>.sqlite.enc
#
# Exit codes: 0 = the backup restored and served /healthz in drill mode;
#             1 = restore failed / server did not answer / a guard was missing.
set -euo pipefail

BACKUP_FILE="${1:-}"
if [[ -z "$BACKUP_FILE" ]]; then
  echo "usage: $0 <backup file (.sqlite or .sqlite.enc)>" >&2
  exit 1
fi
if [[ ! -f "$BACKUP_FILE" ]]; then
  echo "restore-drill: $BACKUP_FILE does not exist" >&2
  exit 1
fi

: "${BACKUP_ENCRYPTION_KEY:?restore-drill: BACKUP_ENCRYPTION_KEY must be set (the key the backup was written with)}"
: "${SECRETS_ENCRYPTION_KEY:?restore-drill: SECRETS_ENCRYPTION_KEY must be set (the running deployment key)}"

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/paa-restore-drill.XXXXXX")"
DRILL_DB="$WORK_DIR/drill.sqlite"
PORT="${RESTORE_DRILL_PORT:-8199}"
LOG_FILE="$WORK_DIR/drill.log"
SERVER_PID=""

cleanup() {
  if [[ -n "$SERVER_PID" ]] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT

echo "restore-drill: restoring $BACKUP_FILE into $WORK_DIR (isolated copy)"
DB_PATH="$DRILL_DB" MODE=mock npm run restore -- "$BACKUP_FILE" >/dev/null

if [[ ! -f "$DRILL_DB" ]]; then
  echo "restore-drill: FAILED — restore produced no database" >&2
  exit 1
fi

echo "restore-drill: booting the copy with RESTORE_DRILL=1 on 127.0.0.1:$PORT"
DB_PATH="$DRILL_DB" MODE=mock PORT="$PORT" RESTORE_DRILL=1 \
  node dist/src/cli/serve.js >"$LOG_FILE" 2>&1 &
SERVER_PID=$!

# Wait for the health endpoint (max 30 s), then prove the guards are present.
node - "$PORT" "$LOG_FILE" <<'NODE'
const port = process.argv[2];
const logFile = process.argv[3];
const fs = require("fs");
const deadline = Date.now() + 30_000;
(async () => {
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/healthz`);
      if (res.ok) {
        const text = fs.readFileSync(logFile, "utf8");
        const missing = [
          ["drill banner", /RESTORE DRILL/],
          ["billing disabled", /restore drill — billing sweep disabled/],
        ].filter(([, re]) => !re.test(text)).map(([name]) => name);
        if (missing.length) {
          console.error(`restore-drill: FAILED — restored process is missing guard(s): ${missing.join(", ")}`);
          process.exit(1);
        }
        console.log("restore-drill: OK — the backup restored, the copy served /healthz, and drill guards were active.");
        process.exit(0);
      }
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  console.error("restore-drill: FAILED — the restored copy did not answer /healthz within 30 s");
  process.exit(1);
})();
NODE
