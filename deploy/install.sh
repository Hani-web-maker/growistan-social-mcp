#!/usr/bin/env bash
# One-command install / update on a fresh Ubuntu 24.04 VPS (run as root from the repo clone):
#   git clone git@github.com:Hani-web-maker/growistan-social-mcp.git /opt/growistan-social-mcp
#   cd /opt/growistan-social-mcp && sudo ./deploy/install.sh
# Safe to run again: it never overwrites an existing .env value or bucket.
set -euo pipefail
cd "$(dirname "$0")/.."

say() { printf '\n\033[1m==> %s\033[0m\n' "$*"; }
rand_hex() { openssl rand -hex "$1"; }
rand_b64() { openssl rand -base64 "$1" | tr -d '\n'; }
env_get() { grep -E "^$1=" .env | tail -1 | cut -d= -f2- || true; }
env_set() { # set KEY=VALUE only if KEY is missing or empty
  local k="$1" v="$2"
  if grep -qE "^$k=." .env; then return 0; fi
  if grep -qE "^$k=" .env; then sed -i "s|^$k=.*|$k=$v|" .env; else echo "$k=$v" >> .env; fi
}

# SKIP_SYSTEM=1 skips packages and firewall (used by the CI smoke test).
if [ "${SKIP_SYSTEM:-0}" != "1" ]; then
  if [ "$(id -u)" -ne 0 ]; then echo "Run as root (sudo)." >&2; exit 1; fi

  say "Packages (Docker from Ubuntu's repositories)"
  if ! command -v docker >/dev/null || ! docker compose version >/dev/null 2>&1; then
    apt-get update -y
    apt-get install -y docker.io docker-compose-v2 openssl curl ufw
    systemctl enable --now docker
  fi

  say "Firewall: SSH, HTTP, HTTPS only"
  ufw allow OpenSSH >/dev/null; ufw allow 80/tcp >/dev/null; ufw allow 443/tcp >/dev/null; ufw allow 443/udp >/dev/null
  ufw --force enable >/dev/null
fi

say "Secrets (.env, mode 600; generated values are never printed)"
[ -f .env ] || cp .env.example .env
chmod 600 .env
env_set NODE_ENV production
env_set POSTGRES_PASSWORD "$(rand_hex 24)"
env_set APP_DB_PASSWORD "$(rand_hex 24)"
env_set WORKER_DB_PASSWORD "$(rand_hex 24)"
env_set GARAGE_RPC_SECRET "$(rand_hex 32)"
env_set GARAGE_ADMIN_TOKEN "$(rand_hex 32)"
env_set ENCRYPTION_KEYS "k1:$(rand_b64 32)"
env_set ENCRYPTION_ACTIVE_KEY_ID k1
env_set SESSION_SECRET "$(rand_hex 32)"
env_set BACKUP_PASSPHRASE "$(rand_b64 32)"

say "Object storage (Garage)"
docker compose up -d garage
G="docker compose exec -T garage /garage"
for _ in $(seq 1 30); do $G status >/dev/null 2>&1 && break; sleep 1; done
if $G status 2>/dev/null | grep -q "NO ROLE ASSIGNED"; then
  NODE=$($G node id -q | cut -d@ -f1)
  $G layout assign -z dc1 -c "${GARAGE_CAPACITY:-40G}" "$NODE" >/dev/null
  $G layout apply --version 1 >/dev/null
fi
PRIV=$(env_get S3_BUCKET_PRIVATE); PRIV=${PRIV:-growistan-media-private}
PUB=$(env_get S3_BUCKET_PUBLIC); PUB=${PUB:-media.growistan.com}
for b in "$PRIV" "$PUB"; do $G bucket info "$b" >/dev/null 2>&1 || $G bucket create "$b" >/dev/null; done
if ! $G key info growistan-app >/dev/null 2>&1; then $G key create growistan-app >/dev/null; fi
for b in "$PRIV" "$PUB"; do $G bucket allow --read --write --owner "$b" --key growistan-app >/dev/null; done
# The backup runner reads both buckets with its own read-only key.
if ! $G key info growistan-backup >/dev/null 2>&1; then $G key create growistan-backup >/dev/null; fi
for b in "$PRIV" "$PUB"; do $G bucket allow --read "$b" --key growistan-backup >/dev/null; done
if [ -z "$(env_get BACKUP_SOURCE_ACCESS_KEY_ID)" ]; then
  INFO=$($G key info growistan-backup --show-secret)
  env_set BACKUP_SOURCE_ACCESS_KEY_ID "$(echo "$INFO" | awk '/Key ID/{print $3}')"
  env_set BACKUP_SOURCE_SECRET_ACCESS_KEY "$(echo "$INFO" | awk '/Secret key/{print $3}')"
fi
$G bucket website --allow "$PUB" >/dev/null
if [ -z "$(env_get S3_ACCESS_KEY_ID)" ]; then
  INFO=$($G key info growistan-app --show-secret)
  env_set S3_ACCESS_KEY_ID "$(echo "$INFO" | awk '/Key ID/{print $3}')"
  env_set S3_SECRET_ACCESS_KEY "$(echo "$INFO" | awk '/Secret key/{print $3}')"
fi

say "Checking required settings"
missing=()
for k in PUBLIC_BASE_URL MEDIA_PUBLIC_BASE_URL ALLOWED_GOOGLE_EMAILS GOOGLE_CLIENT_ID GOOGLE_CLIENT_SECRET; do
  [ -n "$(env_get $k)" ] || missing+=("$k")
done
[ -n "$(env_get BACKUP_S3_ENDPOINT)$(env_get BACKUP_REMOTE)" ] ||
  echo "   note: BACKUP_S3_* is empty: backups stay on this server only (docs/ACTIONS-FOR-HANZALA.md)."
for k in META_APP_ID META_APP_SECRET LINKEDIN_CLIENT_ID LINKEDIN_CLIENT_SECRET; do
  [ -n "$(env_get $k)" ] || echo "   note: $k is empty: that platform cannot be connected until you set it."
done
if [ ${#missing[@]} -gt 0 ]; then
  echo "Set these in $(pwd)/.env, then run this script again: ${missing[*]}" >&2
  exit 2
fi

say "Build and start"
mkdir -p backups
docker compose up -d --build --remove-orphans
for _ in $(seq 1 60); do
  if docker compose exec -T app node -e "fetch('http://127.0.0.1:3000/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))" 2>/dev/null; then
    say "Healthy. MCP endpoint: $(env_get PUBLIC_BASE_URL)/mcp"
    docker compose ps
    exit 0
  fi
  sleep 2
done
echo "The app did not become healthy. Logs: docker compose logs app worker" >&2
exit 1
