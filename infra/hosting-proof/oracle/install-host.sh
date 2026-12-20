#!/usr/bin/env bash
# Owner-run on an already provisioned Ubuntu 24.04 host. No OCI API, account,
# public listener, firewall rule, secret, service start or cloud resource is created.
set -euo pipefail

PIN=5321c7d49800adaa39614d87086f89561a7c6c7c
NODE_VERSION=22.24.0
NPM_VERSION=10.9.9
REPO_DIR=${1:-/opt/ars/app}
BASE=/opt/ars
USER_NAME=ars

if [[ ${EUID} -ne 0 ]]; then echo 'Run as root (sudo) on the owner-provisioned host.' >&2; exit 1; fi
if [[ ! -r /etc/os-release ]]; then echo 'Ubuntu 24.04 is required.' >&2; exit 1; fi
# shellcheck disable=SC1091
. /etc/os-release
if [[ ${ID:-} != ubuntu || ${VERSION_ID:-} != 24.04 ]]; then echo 'Ubuntu 24.04 is required for this proof.' >&2; exit 1; fi
if [[ ! -d /run/systemd/system ]]; then echo 'A systemd-based VM is required.' >&2; exit 1; fi
if [[ ! -d "$REPO_DIR/.git" ]]; then echo "A checkout is required at $REPO_DIR; see README.md. No clone is performed by this script." >&2; exit 1; fi
if [[ -e "$REPO_DIR/.env" || -L "$REPO_DIR/.env" ]]; then echo "Refusing checkout .env; use /etc/ars/ars.env instead." >&2; exit 1; fi
REPO_DIR=$(realpath "$REPO_DIR")
git_repo() { git -c safe.directory="$REPO_DIR" -C "$REPO_DIR" "$@"; }
if ! git_repo merge-base --is-ancestor "$PIN" HEAD; then echo 'The checkout does not contain the pinned source commit.' >&2; exit 1; fi
if ! git_repo diff --quiet "$PIN" HEAD -- src package.json package-lock.json tsconfig.json migrations tessdata ||
   ! git_repo diff --quiet -- src package.json package-lock.json tsconfig.json migrations tessdata ||
   ! git_repo diff --cached --quiet -- src package.json package-lock.json tsconfig.json migrations tessdata ||
   [[ -n "$(git_repo ls-files --others --exclude-standard -- src migrations tessdata)" ]]; then
  echo 'Application source differs from the pinned commit; refusing to label this installation as the proof.' >&2; exit 1
fi

case "$(uname -m)" in
  aarch64|arm64) ARCH=arm64; SHA=2c80687029b236cb3db838be270e061391b6cee0bf32ac9aa303a3f15c405152 ;;
  x86_64|amd64) ARCH=x64; SHA=d97f6cf3dcda8aac8401ffc168b0e6b6debb387a10816752e40e4bc88de33fa2 ;;
  *) echo 'Unsupported architecture: expected aarch64/arm64 or x86_64/amd64.' >&2; exit 1 ;;
esac

apt-get update
apt-get install -y ca-certificates curl xz-utils git build-essential python3 pkg-config \
  libcairo2-dev libpango1.0-dev libjpeg-dev libgif-dev librsvg2-dev fonts-dejavu-core rclone

if ! id "$USER_NAME" >/dev/null 2>&1; then
  useradd --system --user-group --home-dir "$BASE" --no-create-home --shell /usr/sbin/nologin "$USER_NAME"
fi
for directory in "$BASE" /etc/ars "$BASE/data" "$BASE/backups" "$BASE/logs" "$BASE/runtime" "$BASE/data/archive"; do
  if [[ -L "$directory" ]]; then echo "Refusing symlink for managed directory: $directory" >&2; exit 1; fi
done
install -d -m 0755 -o root -g root "$BASE"
install -d -m 0750 -o root -g "$USER_NAME" /etc/ars
install -d -m 0750 -o "$USER_NAME" -g "$USER_NAME" "$BASE/data" "$BASE/backups" "$BASE/logs" "$BASE/runtime" "$BASE/data/archive"
if [[ ! -d "$REPO_DIR/tessdata" ]]; then echo 'Tracked tessdata directory missing.' >&2; exit 1; fi
if [[ ! -f "$REPO_DIR/tessdata/eng.traineddata.gz" ]]; then echo 'Tracked English OCR model missing.' >&2; exit 1; fi
if [[ "$(stat -c %U "$REPO_DIR")" != "$USER_NAME" ]]; then
  echo "Checkout must be owned by $USER_NAME (do not recursively chown unrelated paths)." >&2; exit 1
fi
if [[ -e "$REPO_DIR/logs" && ! -L "$REPO_DIR/logs" ]]; then
  echo "Refusing to replace existing $REPO_DIR/logs; move it to $BASE/logs and link it manually." >&2; exit 1
fi
if [[ -L "$REPO_DIR/logs" && "$(readlink -f "$REPO_DIR/logs")" != "$BASE/logs" ]]; then
  echo "Refusing checkout logs symlink to a path other than $BASE/logs." >&2; exit 1
fi
if [[ ! -e "$REPO_DIR/logs" ]]; then ln -s "$BASE/logs" "$REPO_DIR/logs"; fi
if [[ ! -d "$REPO_DIR/node_modules" ]]; then install -d -m 0750 -o "$USER_NAME" -g "$USER_NAME" "$REPO_DIR/node_modules"; fi
for directory in "$REPO_DIR/node_modules" "$REPO_DIR/tessdata"; do
  if [[ "$(stat -c %U "$directory")" != "$USER_NAME" ]]; then echo "Directory must be owned by $USER_NAME: $directory" >&2; exit 1; fi
done
if [[ -e "$REPO_DIR/dist" && "$(stat -c %U "$REPO_DIR/dist")" != "$USER_NAME" ]]; then
  echo "Existing dist must be owned by $USER_NAME: $REPO_DIR/dist" >&2; exit 1
fi
if [[ -e "$BASE/node" && ! -L "$BASE/node" ]]; then echo "Refusing to replace non-symlink $BASE/node." >&2; exit 1; fi

NODE_DIR="$BASE/node-v$NODE_VERSION"
if [[ ! -x "$NODE_DIR/bin/node" ]]; then
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  archive="node-v$NODE_VERSION-linux-$ARCH.tar.xz"
  curl -fsSL --retry 3 "https://nodejs.org/dist/v$NODE_VERSION/$archive" -o "$tmp/$archive"
  printf '%s  %s\n' "$SHA" "$tmp/$archive" | sha256sum -c -
  install -d -m 0755 -o root -g root "$NODE_DIR"
  tar -xJf "$tmp/$archive" -C "$NODE_DIR" --strip-components=1
fi
ln -sfn "$NODE_DIR" "$BASE/node"
[[ "$("$BASE/node/bin/node" -v)" == "v$NODE_VERSION" ]]
[[ "$(PATH="$BASE/node/bin:$PATH" "$BASE/node/bin/npm" -v)" == "$NPM_VERSION" ]]

runuser -u "$USER_NAME" -- env HOME="$BASE/runtime" PATH="$BASE/node/bin:$PATH" npm_config_cache="$BASE/runtime/npm-cache" npm_config_nodedir="$BASE/node" \
  bash -c 'cd "$1" && npm ci --no-audit --no-fund && npm run build && node -e "require(\"canvas\"); require(\"better-sqlite3\"); require(\"sharp\")"' _ "$REPO_DIR"

HERE=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
for file in ars.service ars-backup.service ars-backup-failure-email.service ars-backup.timer ars-retain.service ars-retain.timer; do
  install -m 0644 -o root -g root "$HERE/$file" "/etc/systemd/system/$file"
done
if [[ ! -e /etc/ars/ars.env ]]; then
  install -m 0640 -o root -g "$USER_NAME" "$HERE/ars.env.example" /etc/ars/ars.env
fi
if [[ ! -e /etc/ars/rclone.conf ]]; then
  install -m 0640 -o root -g "$USER_NAME" "$HERE/rclone.conf.example" /etc/ars/rclone.conf
fi
for file in /etc/ars/ars.env /etc/ars/rclone.conf; do
  if [[ -L "$file" || ! -f "$file" ]]; then echo "Refusing non-regular config: $file" >&2; exit 1; fi
  chown root:"$USER_NAME" "$file"
  chmod 0640 "$file"
done
systemctl daemon-reload
systemd-analyze verify /etc/systemd/system/ars.service /etc/systemd/system/ars-backup.service /etc/systemd/system/ars-backup-failure-email.service /etc/systemd/system/ars-backup.timer /etc/systemd/system/ars-retain.service /etc/systemd/system/ars-retain.timer
printf '%s\n' 'Prepared only. No service was started or enabled; no firewall rule or public endpoint was created.'
