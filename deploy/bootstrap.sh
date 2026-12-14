#!/usr/bin/env bash
# One-command bootstrap for the default Ailora appliance stack.
# Starts ailora-core + sandbox-broker together (sandbox is part of the default stack,
# not a Settings toggle). Generates local secrets into a gitignored .env if missing.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

if ! command -v docker >/dev/null 2>&1; then
  echo "error: docker is required (Docker Engine or Docker Desktop with Compose v2)." >&2
  exit 1
fi

ENV_FILE="${AILORA_ENV_FILE:-$ROOT_DIR/.env}"
DATA_DIR="${AILORA_DATA_HOST_DIR:-$ROOT_DIR/ailora-data}"

if [ ! -f "$ENV_FILE" ]; then
  if ! command -v openssl >/dev/null 2>&1; then
    echo "error: openssl is required to generate local secrets." >&2
    exit 1
  fi
  umask 077
  MASTER_KEY="$(openssl rand -base64 32)"
  BROKER_SECRET="$(openssl rand -hex 32)"
  cat >"$ENV_FILE" <<EOF
AILORA_MASTER_KEY=$MASTER_KEY
AILORA_BROKER_SECRET=$BROKER_SECRET
AILORA_DATA_HOST_DIR=$DATA_DIR
EOF
  chmod 600 "$ENV_FILE"
  echo "Created $ENV_FILE with fresh local secrets (gitignored; keep it private)."
else
  echo "Using existing $ENV_FILE."
fi

mkdir -p "$DATA_DIR"/{data,vault,memory/reflections,memory/inbox,config/skills,library,tasks,cache,logs}
chmod 700 "$DATA_DIR/vault" 2>/dev/null || true

docker compose --env-file "$ENV_FILE" -f deploy/compose.yaml up -d
docker compose --env-file "$ENV_FILE" -f deploy/compose.yaml ps
echo "Ailora is starting. Health: http://127.0.0.1:8080/healthz"
echo "Sandbox-broker starts automatically with the core stack; no Settings switch is needed."
