#!/usr/bin/env bash
# Ailora Zero-Docker Personal Linux VPS Installer (4C8G friendly, ADR-0092 / ADR-0096).
#
# Installs Ailora as a dedicated non-root systemd service bound strictly to 127.0.0.1:8080,
# creates a PEP-668-safe Python venv with sherpa-onnx for local voice input, configures an
# OS-isolated 64-hex AILORA_MASTER_KEY (chmod 600 root:root), and optionally exposes HTTPS
# over your private Tailscale tailnet (`tailscale serve --bg http://127.0.0.1:8080`) with zero
# public open ports and zero custom domain required.
set -euo pipefail

APP_DIR="${AILORA_INSTALL_DIR:-/usr/local/share/ailora}"
DATA_DIR="${AILORA_DATA_DIR:-/var/lib/ailora}"
ENV_FILE="${AILORA_ENV_FILE:-/etc/ailora/ailora.env}"
SERVICE_USER="${AILORA_USER:-ailora}"
PORT="${AILORA_PORT:-8080}"
REPO_URL="${AILORA_REPO_URL:-https://github.com/Ebonyhtx/ailora.git}"

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  echo "Please run as root (e.g. sudo bash deploy/install-vps.sh)." >&2
  exit 1
fi

if ! [[ "${PORT}" =~ ^[0-9]+$ ]] || (( PORT < 1 || PORT > 65535 )); then
  echo "Invalid AILORA_PORT: ${PORT} (must be 1..65535)." >&2
  exit 1
fi

echo "==> [1/6] Checking system packages (git, curl, python3-venv, qrencode)..."
if command -v apt-get >/dev/null 2>&1; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq ca-certificates curl git python3 python3-venv qrencode >/dev/null
fi

if ! command -v node >/dev/null 2>&1 || [[ "$(node -p 'Number(process.versions.node.split(".")[0])')" -lt 24 ]]; then
  echo "==> Installing Node.js 24 LTS..."
  curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
  apt-get install -y -qq nodejs >/dev/null
fi

if ! command -v pnpm >/dev/null 2>&1; then
  corepack enable
  corepack prepare pnpm@10.33.2 --activate
fi

echo "==> [2/6] Creating dedicated non-root user (${SERVICE_USER}) & directories..."
if ! id -u "${SERVICE_USER}" >/dev/null 2>&1; then
  useradd --system --create-home --shell /usr/sbin/nologin "${SERVICE_USER}"
fi
ENV_DIR="$(dirname "${ENV_FILE}")"
install -d -o "${SERVICE_USER}" -g "${SERVICE_USER}" -m 755 "${APP_DIR}"
install -d -o "${SERVICE_USER}" -g "${SERVICE_USER}" -m 750 "${DATA_DIR}"
install -d -o root -g root -m 700 "${ENV_DIR}"

echo "==> [3/6] Syncing & building Ailora in ${APP_DIR}..."
if [[ -d "${APP_DIR}/.git" ]]; then
  chown -R "${SERVICE_USER}:${SERVICE_USER}" "${APP_DIR}"
  su -s /bin/bash "${SERVICE_USER}" -- -c 'git -C "$1" fetch --depth 1 origin main && git -C "$1" reset --hard origin/main' _ "${APP_DIR}"
elif [[ -f "./package.json" ]] && grep -q '"name": "ailora"' ./package.json; then
  SRC_REAL="$(readlink -f .)"
  DST_REAL="$(readlink -f "${APP_DIR}")"
  if [[ "${SRC_REAL}" != "${DST_REAL}" ]]; then
    cp -a . "${APP_DIR}/"
  fi
else
  su -s /bin/bash "${SERVICE_USER}" -- -c 'git clone --depth 1 "$1" "$2"' _ "${REPO_URL}" "${APP_DIR}"
fi

chown -R "${SERVICE_USER}:${SERVICE_USER}" "${APP_DIR}" "${DATA_DIR}"
su -s /bin/bash "${SERVICE_USER}" -- -c 'cd "$1" && pnpm install --frozen-lockfile && pnpm build' _ "${APP_DIR}"

echo "==> [4/6] Setting up PEP-668-safe local voice venv (${DATA_DIR}/voice/venv)..."
VOICE_VENV="${DATA_DIR}/voice/venv"
if [[ ! -x "${VOICE_VENV}/bin/python" ]]; then
  su -s /bin/bash "${SERVICE_USER}" -- -c 'mkdir -p "$1/voice" && python3 -m venv "$2"' _ "${DATA_DIR}" "${VOICE_VENV}"
fi
su -s /bin/bash "${SERVICE_USER}" -- -c '"$1/bin/pip" install -q --upgrade pip sherpa-onnx' _ "${VOICE_VENV}"

echo "==> [5/6] Writing hardened environment config (${ENV_FILE})..."
TS_ORIGIN=""
if command -v tailscale >/dev/null 2>&1; then
  TS_DNS="$(tailscale status --json 2>/dev/null | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));const n=(d.Self&&d.Self.DNSName||'').replace(/\.$/,'');if(n)process.stdout.write(n);" 2>/dev/null || true)"
  if [[ -n "${TS_DNS}" ]]; then
    TS_ORIGIN="https://${TS_DNS}"
  fi
fi

if [[ ! -f "${ENV_FILE}" ]]; then
  MASTER_KEY="$(openssl rand -hex 32 2>/dev/null || node -e "process.stdout.write(require('crypto').randomBytes(32).toString('hex'))")"
  # Create with 0600 root:root BEFORE writing secrets: systemd reads EnvironmentFile as root
  # before dropping to User=${SERVICE_USER}, so untrusted local-exec child processes can never
  # read AILORA_MASTER_KEY from disk (ADR-0096).
  install -o root -g root -m 600 /dev/null "${ENV_FILE}"
  {
    echo "NODE_ENV=production"
    echo "AILORA_HOST=127.0.0.1"
    echo "AILORA_PORT=${PORT}"
    echo "AILORA_DOMAIN=localhost"
    echo "AILORA_DATA_DIR=${DATA_DIR}"
    echo "AILORA_MASTER_KEY=${MASTER_KEY}"
    echo "AILORA_LOCAL_EXEC_ENABLED=true"
    # Keep Chromium OS sandbox enabled by default (ADR-0092). On Ubuntu 24.04 with AppArmor
    # unprivileged-userns restrictions, opt in explicitly only if Chromium reports a sandbox error:
    # AILORA_BROWSER_NO_SANDBOX=true
    if [[ -n "${TS_ORIGIN}" ]]; then
      echo "AILORA_PUBLIC_ORIGIN=${TS_ORIGIN}"
    fi
  } > "${ENV_FILE}"
fi

echo "==> [6/6] Installing & starting systemd service (ailora.service)..."
cat > /etc/systemd/system/ailora.service <<EOF
[Unit]
Description=Ailora Personal Attention Steward (Zero-Docker)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${SERVICE_USER}
Group=${SERVICE_USER}
WorkingDirectory=${APP_DIR}
EnvironmentFile=${ENV_FILE}
ExecStart=$(command -v node) ${APP_DIR}/apps/server/dist/cli.js
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable ailora.service
systemctl restart ailora.service

if [[ -n "${TS_ORIGIN}" ]]; then
  echo "==> Configuring Tailscale Serve private HTTPS -> http://127.0.0.1:${PORT}..."
  tailscale serve --bg "http://127.0.0.1:${PORT}" || true
fi

PAIR_ORIGIN="${TS_ORIGIN:-http://127.0.0.1:${PORT}}"

echo ""
echo "============================================================"
echo "  Ailora is installed and running via systemd (ailora.service)"
echo "  Local bind:   http://127.0.0.1:${PORT}"
if [[ -n "${TS_ORIGIN}" ]]; then
echo "  Tailscale:    ${TS_ORIGIN}"
fi
echo "  Data dir:     ${DATA_DIR}"
echo "  Config file:  ${ENV_FILE} (0600 root:root)"
echo ""
echo "  Next: print a one-time QR code & pairing link (no secret env needed):"
echo "    sudo -u ${SERVICE_USER} node ${APP_DIR}/apps/server/dist/cli.js pair --data-dir ${DATA_DIR} --origin ${PAIR_ORIGIN}"
echo "============================================================"
