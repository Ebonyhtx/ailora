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
INSTALL_DEV_TOOLCHAINS="${AILORA_INSTALL_DEV_TOOLCHAINS:-true}"

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  echo "Please run as root (e.g. sudo bash deploy/install-vps.sh)." >&2
  exit 1
fi

if ! [[ "${PORT}" =~ ^[0-9]+$ ]] || (( PORT < 1 || PORT > 65535 )); then
  echo "Invalid AILORA_PORT: ${PORT} (must be 1..65535)." >&2
  exit 1
fi

is_protected_home_path() {
  case "$1" in
    /home|/home/*|/root|/root/*|/run/user|/run/user/*) return 0 ;;
    *) return 1 ;;
  esac
}

APP_REAL="$(realpath -m "${APP_DIR}")"
DATA_REAL="$(realpath -m "${DATA_DIR}")"
if is_protected_home_path "${APP_REAL}"; then
  echo "AILORA_INSTALL_DIR (${APP_DIR}) cannot live under /home, /root, or /run/user because ailora.service sets ProtectHome=true." >&2
  exit 1
fi
if is_protected_home_path "${DATA_REAL}"; then
  echo "AILORA_DATA_DIR (${DATA_DIR}) cannot live under /home, /root, or /run/user because ailora.service sets ProtectHome=true." >&2
  exit 1
fi

echo "==> [1/6] Checking system packages (git, curl, python3-venv, qrencode, CJK fonts, bubblewrap, socat, native Chrome, dev toolchains)..."
if command -v apt-get >/dev/null 2>&1; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq ca-certificates curl gnupg git python3 python3-venv python3-pip qrencode fonts-noto-cjk xvfb bubblewrap socat >/dev/null
  if [[ "${INSTALL_DEV_TOOLCHAINS}" == "true" ]]; then
    echo "==> Installing out-of-the-box Go, Rust, C/C++ build tools & ffmpeg..."
    apt-get install -y -qq build-essential pkg-config golang-go rustc cargo ffmpeg >/dev/null
  fi
  if [[ "$(dpkg --print-architecture 2>/dev/null || uname -m)" == "amd64" ]]; then
    if ! command -v google-chrome-stable >/dev/null 2>&1; then
      echo "==> Installing official Google Chrome Stable for native browser automation (ADR-0104)..."
      install -d -m 755 /etc/apt/keyrings
      curl -fsSL https://dl.google.com/linux/linux_signing_key.pub | gpg --yes --dearmor -o /etc/apt/keyrings/google-chrome.gpg
      chmod 644 /etc/apt/keyrings/google-chrome.gpg
      echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/google-chrome.gpg] https://dl.google.com/linux/chrome/deb/ stable main" > /etc/apt/sources.list.d/google-chrome.list
      apt-get update -qq
      apt-get install -y -qq google-chrome-stable >/dev/null
    fi
  elif ! command -v chromium >/dev/null 2>&1 && ! command -v chromium-browser >/dev/null 2>&1; then
    echo "==> Installing system Chromium fallback on non-amd64 architecture (ADR-0104)..."
    apt-get install -y -qq chromium >/dev/null 2>&1 || apt-get install -y -qq chromium-browser >/dev/null 2>&1 || true
  fi
  # On Ubuntu 24.04+ (AppArmor 4.0) with unprivileged userns restrictions, install an unconfined
  # userns profile for official Chrome ONLY if the distro does not already ship /etc/apparmor.d/chrome.
  if [[ -x /opt/google/chrome/chrome && -f /etc/apparmor.d/abi/4.0 && ! -f /etc/apparmor.d/chrome ]] && command -v apparmor_parser >/dev/null 2>&1; then
    cat > /etc/apparmor.d/ailora-google-chrome <<'AAPROFILE'
abi <abi/4.0>,
include <tunables/global>

profile ailora-google-chrome /opt/google/chrome/chrome flags=(unconfined) {
  userns,
  include if exists <local/ailora-google-chrome>
}
AAPROFILE
    if ! apparmor_parser -r /etc/apparmor.d/ailora-google-chrome 2>/dev/null; then
      rm -f /etc/apparmor.d/ailora-google-chrome
    fi
  fi
  # On Ubuntu 24.04+ (AppArmor 4.0) with unprivileged userns restrictions, install an unconfined
  # userns profile for bubblewrap (ADR-0115) ONLY if /etc/apparmor.d/bwrap does not already exist.
  if [[ -x /usr/bin/bwrap && -f /etc/apparmor.d/abi/4.0 && ! -f /etc/apparmor.d/bwrap ]] && command -v apparmor_parser >/dev/null 2>&1; then
    cat > /etc/apparmor.d/bwrap <<'AAPROFILE'
abi <abi/4.0>,
include <tunables/global>

profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
  include if exists <local/bwrap>
}
AAPROFILE
    if ! apparmor_parser -r /etc/apparmor.d/bwrap 2>/dev/null; then
      rm -f /etc/apparmor.d/bwrap
    fi
  fi
fi

# Prefer system /usr/bin/node when already >=24; never let a /home, /root, or symlinked nvm binary
# slip into ailora.service (ProtectHome=true would fail with 203/EXEC).
NODE_BIN=""
for candidate in /usr/bin/node /usr/local/bin/node "$(command -v node 2>/dev/null || true)"; do
  [[ -n "${candidate}" && -x "${candidate}" ]] || continue
  CAND_REAL="$(realpath -m "${candidate}")"
  if is_protected_home_path "${CAND_REAL}"; then
    continue
  fi
  if [[ "$("${candidate}" -p 'Number(process.versions.node.split(".")[0])' 2>/dev/null || echo 0)" -ge 24 ]]; then
    NODE_BIN="${candidate}"
    break
  fi
done
if [[ -z "${NODE_BIN}" ]]; then
  echo "==> Installing system Node.js 24 LTS (/usr/bin/node)..."
  curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
  apt-get install -y -qq nodejs >/dev/null
  NODE_BIN="/usr/bin/node"
fi

NODE_DIR="$(dirname "${NODE_BIN}")"
NPM_BIN="${NODE_DIR}/npm"
SYS_PATH="${NODE_DIR}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
SERVICE_PATH="/usr/local/go/bin:${SYS_PATH}"

# Install pnpm as a self-contained global package via system npm (replacing any runtime-downloading
# corepack shim or /home-scoped pnpm that breaks offline local-exec jobs under ProtectHome=true).
PNPM_BIN="$(PATH="${SYS_PATH}" command -v pnpm 2>/dev/null || true)"
NEED_PNPM_INSTALL=false
if [[ -z "${PNPM_BIN}" ]]; then
  NEED_PNPM_INSTALL=true
else
  PNPM_REAL="$(realpath -m "${PNPM_BIN}")"
  if is_protected_home_path "${PNPM_REAL}" || [[ "${PNPM_REAL}" == *corepack* ]] || grep -qi 'corepack' "${PNPM_BIN}" 2>/dev/null; then
    NEED_PNPM_INSTALL=true
  elif [[ "$(PATH="${SYS_PATH}" "${PNPM_BIN}" --version 2>/dev/null || true)" != "10.33.2" ]]; then
    NEED_PNPM_INSTALL=true
  fi
fi
if [[ "${NEED_PNPM_INSTALL}" == "true" ]]; then
  if [[ -n "${PNPM_BIN}" ]]; then
    PATH="${SYS_PATH}" corepack disable --install-directory "$(dirname "${PNPM_BIN}")" pnpm 2>/dev/null || true
  fi
  PATH="${SYS_PATH}" corepack disable pnpm 2>/dev/null || true
  # Scrub caller HOME / NPM_CONFIG_PREFIX / .npmrc (e.g. under `sudo -E`) so global pnpm never
  # lands inside a user home directory hidden by ProtectHome=true.
  env -u NPM_CONFIG_PREFIX -u npm_config_prefix -u NPM_CONFIG_USERCONFIG -u npm_config_userconfig \
    -u NPM_CONFIG_GLOBALCONFIG -u npm_config_globalconfig \
    HOME=/root NPM_CONFIG_USERCONFIG=/dev/null PATH="${SYS_PATH}" \
    "${NPM_BIN}" install -g --force pnpm@10.33.2 >/dev/null
  PNPM_AFTER="$(PATH="${SYS_PATH}" command -v pnpm 2>/dev/null || true)"
  if [[ -z "${PNPM_AFTER}" ]] || is_protected_home_path "$(realpath -m "${PNPM_AFTER}")"; then
    echo "Failed to install system-accessible pnpm@10.33.2 outside /home or /root." >&2
    exit 1
  fi
fi

echo "==> [2/6] Creating dedicated non-root user (${SERVICE_USER}) & directories..."
if ! id -u "${SERVICE_USER}" >/dev/null 2>&1; then
  useradd --system --create-home --shell /usr/sbin/nologin "${SERVICE_USER}"
fi
ENV_DIR="$(realpath -m "$(dirname "${ENV_FILE}")")"
install -d -o "${SERVICE_USER}" -g "${SERVICE_USER}" -m 755 "${APP_DIR}"
install -d -o "${SERVICE_USER}" -g "${SERVICE_USER}" -m 750 "${DATA_DIR}" "${DATA_DIR}/playwright"
if is_protected_home_path "${ENV_DIR}"; then
  mkdir -p "${ENV_DIR}"
else
  case "${ENV_DIR}" in
    /|/etc|/etc/default|/etc/sysconfig|/usr|/usr/local|/usr/local/etc|/var|/var/lib|/var/tmp|/opt|/tmp|/run)
      # Shared system directory: never tighten directory mode with chmod 700.
      mkdir -p "${ENV_DIR}"
      ;;
    *)
      install -d -o root -g root -m 700 "${ENV_DIR}"
      ;;
  esac
fi

echo "==> [3/6] Syncing & building Ailora in ${APP_DIR}..."
if [[ -d "${APP_DIR}/.git" ]]; then
  chown -R "${SERVICE_USER}:${SERVICE_USER}" "${APP_DIR}"
  su -s /bin/bash "${SERVICE_USER}" -- -c 'export PATH="$1"; git -C "$2" fetch --depth 1 origin main && git -C "$2" reset --hard origin/main' _ "${SYS_PATH}" "${APP_DIR}"
elif [[ -f "./package.json" ]] && grep -q '"name": "ailora"' ./package.json; then
  SRC_REAL="$(readlink -f .)"
  DST_REAL="$(readlink -f "${APP_DIR}")"
  if [[ "${SRC_REAL}" != "${DST_REAL}" ]]; then
    cp -a . "${APP_DIR}/"
  fi
else
  su -s /bin/bash "${SERVICE_USER}" -- -c 'export PATH="$1"; git clone --depth 1 "$2" "$3"' _ "${SYS_PATH}" "${REPO_URL}" "${APP_DIR}"
fi

chown -R "${SERVICE_USER}:${SERVICE_USER}" "${APP_DIR}" "${DATA_DIR}"
su -s /bin/bash "${SERVICE_USER}" -- -c 'export PATH="$1"; cd "$2" && pnpm install --frozen-lockfile && pnpm build' _ "${SYS_PATH}" "${APP_DIR}"

echo "==> [4/6] Setting up PEP-668-safe local voice venv (${DATA_DIR}/voice/venv)..."
VOICE_VENV="${DATA_DIR}/voice/venv"
if [[ ! -x "${VOICE_VENV}/bin/python" ]]; then
  su -s /bin/bash "${SERVICE_USER}" -- -c 'export PATH="$1"; mkdir -p "$2/voice" && python3 -m venv "$3"' _ "${SYS_PATH}" "${DATA_DIR}" "${VOICE_VENV}"
fi
su -s /bin/bash "${SERVICE_USER}" -- -c 'export PATH="$1"; "$2/bin/pip" install -q --upgrade pip sherpa-onnx' _ "${SYS_PATH}" "${VOICE_VENV}"

echo "==> [5/6] Writing hardened environment config (${ENV_FILE})..."
TS_ORIGIN=""
if command -v tailscale >/dev/null 2>&1; then
  TS_DNS="$(tailscale status --json 2>/dev/null | "${NODE_BIN}" -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));const n=(d.Self&&d.Self.DNSName||'').replace(/\.$/,'');if(n)process.stdout.write(n);" 2>/dev/null || true)"
  if [[ -n "${TS_DNS}" ]]; then
    TS_ORIGIN="https://${TS_DNS}"
  fi
fi

if [[ ! -f "${ENV_FILE}" ]]; then
  MASTER_KEY="$(openssl rand -hex 32 2>/dev/null || "${NODE_BIN}" -e "process.stdout.write(require('crypto').randomBytes(32).toString('hex'))")"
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
else
  # Enforce 0600 root:root even on Day-2 re-runs of legacy installs.
  chown root:root "${ENV_FILE}"
  chmod 600 "${ENV_FILE}"
fi

echo "==> [6/6] Installing & starting systemd service (ailora.service)..."
# Keep persistent HOME outside DATA_DIR so external CLI OAuth survives restarts while
# honoring cli.js's security invariant that $HOME/.config/ailora/seal.key stays outside DATA_DIR.
HOME_DIR="${DATA_DIR}-home"
mkdir -p "${HOME_DIR}"
chown "${SERVICE_USER}:${SERVICE_USER}" "${HOME_DIR}"
chmod 700 "${HOME_DIR}"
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
RuntimeDirectory=ailora
RuntimeDirectoryMode=0700
Environment="HOME=${HOME_DIR}"
Environment="PLAYWRIGHT_BROWSERS_PATH=${DATA_DIR}/playwright"
Environment="PATH=${SERVICE_PATH}"
EnvironmentFile=${ENV_FILE}
ExecStart=${NODE_BIN} ${APP_DIR}/apps/server/dist/cli.js
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=${DATA_DIR} ${HOME_DIR}
InaccessiblePaths=-/etc/hysteria -/etc/xray -/etc/v2ray -/etc/sing-box -/etc/clash -/usr/local/etc/xray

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
echo "    sudo -u ${SERVICE_USER} ${NODE_BIN} ${APP_DIR}/apps/server/dist/cli.js pair --data-dir ${DATA_DIR} --origin ${PAIR_ORIGIN}"
echo "============================================================"
