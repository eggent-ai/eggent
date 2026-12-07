#!/usr/bin/env bash
set -euo pipefail

fix_auth_dir() {
  local dir="$1"
  if [[ ! -d "$dir" ]]; then
    return 0
  fi

  # data/ can be bind-mounted with root ownership from host;
  # fix only OAuth directories to keep startup fast and scoped.
  sudo chown node:node "$dir" >/dev/null 2>&1 || true
  sudo chmod 700 "$dir" >/dev/null 2>&1 || true
}

fix_auth_file() {
  local file_path="$1"
  if [[ ! -f "$file_path" ]]; then
    return 0
  fi

  sudo chown node:node "$file_path" >/dev/null 2>&1 || true
  sudo chmod 600 "$file_path" >/dev/null 2>&1 || true
}

# Bind-mounted ./data is often created as root on VPS hosts. The container runs
# as node (uid 1000), so fix ownership before creating settings/pi-agent/cache dirs.
DATA_ROOT="/app/data"
PI_AGENT_DIR="${PI_CODING_AGENT_DIR:-/app/data/pi-agent}"
RUNTIME_DIRS=(
  "$PI_AGENT_DIR"
  "${TMPDIR:-/app/data/tmp}"
  "${PLAYWRIGHT_BROWSERS_PATH:-/app/data/ms-playwright}"
  "${npm_config_cache:-/app/data/npm-cache}"
  "${XDG_CACHE_HOME:-/app/data/.cache}"
)

# Do not hide mkdir failures here: continuing with missing runtime dirs only
# produces a less useful EACCES error later in ensure-pi-packages.mjs.
sudo mkdir -p "$DATA_ROOT" "${RUNTIME_DIRS[@]}"
# Fix the data tree, but tolerate read-only bind mounts under /app/data.
# Shared project folders can be mounted read-only by deployments
# (for example /app/data/projects/.shared/<folder>), and chown on those paths
# returns "Read-only file system". That must not make the container restart-loop.
sudo chown -R node:node "$DATA_ROOT" >/tmp/eggent-data-chown.log 2>&1 || true
sudo chmod u+rwX "$DATA_ROOT" >/dev/null 2>&1 || true
for dir in "${RUNTIME_DIRS[@]}"; do
  sudo chown -R node:node "$dir" >/dev/null 2>&1 || true
  sudo chmod u+rwX "$dir" >/dev/null 2>&1 || true
done

fix_auth_dir "/app/data/.codex"
fix_auth_dir "/app/data/.gemini"

fix_auth_file "/app/data/.codex/auth.json"
fix_auth_file "/app/data/.gemini/oauth_creds.json"
sudo chmod 700 "$PI_AGENT_DIR"

fix_auth_file "/app/data/.gemini/settings.json"

# Middleware runs in the Edge runtime and cannot read files. Generate a stable
# cookie-signing secret into the data volume, then expose it as env for both
# middleware verification and Node route handlers.
if [[ -z "${EGGENT_AUTH_SECRET:-}" ]]; then
  AUTH_SECRET_FILE="/app/data/settings/auth-secret"
  sudo mkdir -p "$(dirname "$AUTH_SECRET_FILE")"
  sudo chown node:node "$(dirname "$AUTH_SECRET_FILE")"
  if [[ ! -s "$AUTH_SECRET_FILE" ]]; then
    node -e "process.stdout.write(require('crypto').randomBytes(32).toString('hex'))" > "$AUTH_SECRET_FILE"
  fi
  sudo chown node:node "$AUTH_SECRET_FILE"
  sudo chmod 600 "$AUTH_SECRET_FILE"
  export EGGENT_AUTH_SECRET="$(cat "$AUTH_SECRET_FILE")"
fi

node /app/scripts/ensure-pi-packages.mjs

# Route outbound traffic through an egress proxy when the deployment asks for
# one. Node's global fetch ignores HTTP_PROXY/HTTPS_PROXY/NO_PROXY unless it is
# told to read them, so a deployment behind a mandatory proxy - a corporate
# network, or a region where a provider's endpoint is not reachable directly -
# had no way to make provider calls, Telegram polling or the web tools work at
# all. Enabled only when one of the standard variables is set, so nothing
# changes for anyone who does not need it. Reported as #21 by @nimph977.
if [ -n "${HTTPS_PROXY:-${https_proxy:-}}" ] || [ -n "${HTTP_PROXY:-${http_proxy:-}}" ] || [ -n "${ALL_PROXY:-${all_proxy:-}}" ]; then
  # Asked for, rather than assumed: an older runtime refuses to start on an
  # unknown flag, and a workspace that will not boot is worse than one that
  # ignores a proxy setting.
  if node --use-env-proxy -e "" >/dev/null 2>&1; then
    export NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--use-env-proxy"
    echo "[eggent] outbound proxy enabled from the environment (NO_PROXY is honoured)"
  else
    echo "[eggent] proxy variables are set but this Node build cannot use them; upgrade to Node 22.23 or newer" >&2
  fi
fi

# Node gives its heap about half of the container's memory, and a long piece of
# work with many page images reached that while the container had room to spare:
# the server died in the middle of the turn. Two thirds leaves the rest for the
# commands the agent runs. Only where a limit is set, and never over one the
# deployment chose itself.
MEMORY_MAX="$(cat /sys/fs/cgroup/memory.max 2>/dev/null || true)"
if [[ "$MEMORY_MAX" =~ ^[0-9]+$ && "${NODE_OPTIONS:-}" != *max-old-space-size* ]]; then
  HEAP_MB=$(( MEMORY_MAX / 1048576 * 2 / 3 ))
  if (( HEAP_MB >= 512 && HEAP_MB <= 16384 )); then
    export NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--max-old-space-size=$HEAP_MB"
  fi
fi

# Node closes an idle keep-alive connection after 5 seconds by default, while a
# reverse proxy in front keeps reusing it for far longer. When the two land on
# the same moment the proxy sends a request into a socket Node is closing, and
# the caller gets a 502 with nothing in the application log — the request never
# arrived. In a workspace this hits the first message after the page loads,
# because that is the one preceded by a few seconds of typing: the send fails
# red, and the same message works on the retry.
#
# The rule is that whoever sits in front must close first, so the server side
# has to outlive it. Kept under Node's own 60s headers timeout so nothing else
# starts closing sockets instead.
exec npm run start -- --keepAliveTimeout "${EGGENT_KEEP_ALIVE_TIMEOUT_MS:-30000}"
