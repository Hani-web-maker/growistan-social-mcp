#!/usr/bin/env bash
# Pull a ref and restart (used by the GitHub Actions deploy job over SSH).
#   ./deploy/update.sh [git-ref]   (default: origin/main)
set -euo pipefail
cd "$(dirname "$0")/.."
REF="${1:-origin/main}"
git fetch --tags origin
git rev-parse --verify -q "$REF^{commit}" >/dev/null || REF="origin/$REF"
git checkout --detach "$REF"
docker compose build app
# Migrations run as the database owner in a one-shot container, before the new app starts.
docker compose run --rm migrate
docker compose up -d --remove-orphans
for i in $(seq 1 60); do
  if docker compose exec -T app node -e "fetch('http://127.0.0.1:3000/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))" 2>/dev/null; then
    echo "deployed $(git rev-parse --short HEAD), healthy"; exit 0
  fi
  sleep 2
done
echo "not healthy after deploy; previous images are still available (docker compose logs app)" >&2
exit 1
