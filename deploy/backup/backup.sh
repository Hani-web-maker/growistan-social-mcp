#!/usr/bin/env bash
# Encrypted backups (docs/design/backups.md).
#   backup.sh once    one backup now (database + media sync), then exit
#   backup.sh loop    run daily at BACKUP_HOUR_UTC (default 21 = 02:00 Karachi), forever (the compose service)
#   backup.sh db      database only        backup.sh media   media sync only
# Exit status is non-zero if any step failed; the alert hook (BACKUP_ALERT_URL) is told too.
# shellcheck source=lib.sh
source /usr/local/bin/lib.sh

alert() {
  log "ALERT: $*"
  if [ -n "${BACKUP_ALERT_URL:-}" ]; then
    wget -q -O /dev/null --header 'Content-Type: text/plain' --post-data "$*" "$BACKUP_ALERT_URL" || true
  fi
}

# A folder that does not exist yet (no monthly dump so far, nothing deleted from the media
# store yet) has nothing to prune.
exists() { rclone lsf --max-depth 1 "$1" >/dev/null 2>&1; }

# Delete files older than $2 days under $1.
prune() {
  if exists "$1"; then rclone delete --min-age "${2}d" "$1"; fi
}

backup_db() {
  need_passphrase
  local ts tmp out
  ts="$(date -u +%Y%m%dT%H%M%SZ)"
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"; trap - RETURN' RETURN
  # Custom format: compressed, restorable table by table with pg_restore.
  pg_dump --format=custom --compress=6 --no-owner --file "$tmp/db.dump"
  pg_restore --list "$tmp/db.dump" >/dev/null # the dump is readable
  mkdir -p "$LOCAL_DIR"
  seal "$tmp/db.dump" "$tmp/sealed" "growistan-$ts.dump"
  out="$LOCAL_DIR/growistan-$ts.dump.bin"
  mv "$tmp/sealed/growistan-$ts.dump.bin" "$out"
  sha256sum "$out" | awk '{print $1}' >"$out.sha256"
  log "database dump encrypted: $(basename "$out") ($(stat -c %s "$out") bytes)"
  find "$LOCAL_DIR" -name 'growistan-*.dump.bin*' -mtime +"$LOCAL_KEEP_DAYS" -delete
  find "$LOCAL_DIR" -name 'growistan-*.sql.gz' -mtime +"$LOCAL_KEEP_DAYS" -delete # old format

  if offsite_configured; then
    setup_rclone
    rclone copyto "$out" "$OFFSITE/db/daily/$(basename "$out")"
    rclone copyto "$out.sha256" "$OFFSITE/db/daily/$(basename "$out").sha256"
    if [ "$(date -u +%d)" = "01" ] || [ "${BACKUP_FORCE_MONTHLY:-}" = 1 ]; then
      rclone copyto "$out" "$OFFSITE/db/monthly/$(basename "$out")"
      rclone copyto "$out.sha256" "$OFFSITE/db/monthly/$(basename "$out").sha256"
    fi
    prune "$OFFSITE/db/daily" "$DAILY_KEEP_DAYS"
    prune "$OFFSITE/db/monthly" "$MONTHLY_KEEP_DAYS"
    log "database dump copied off-site"
  else
    log "WARNING: no off-site target (BACKUP_S3_ENDPOINT); the dump is only on this server"
  fi
}

backup_media() {
  need_passphrase
  offsite_configured || { log "no off-site target: media sync skipped"; return 0; }
  setup_rclone
  [ -n "${BACKUP_SOURCE_ACCESS_KEY_ID:-}" ] || die "BACKUP_SOURCE_ACCESS_KEY_ID is not set: run deploy/install.sh"
  local day
  day="$(date -u +%Y%m%d)"
  for bucket in "${S3_BUCKET_PRIVATE:-growistan-media-private}" "${S3_BUCKET_PUBLIC:-media.growistan.com}"; do
    # Files changed or deleted since the last run move to a dated folder instead of vanishing,
    # so a bad deletion can be undone for MEDIA_DELETED_KEEP_DAYS.
    rclone sync "garage:$bucket" "mediavault:current/$bucket" \
      --backup-dir "mediavault:deleted/$day/$bucket" --fast-list --transfers 4
  done
  prune "mediavault:deleted" "$MEDIA_DELETED_KEEP_DAYS"
  if exists "mediavault:deleted"; then rclone rmdirs --leave-root "mediavault:deleted"; fi
  log "media synced off-site (encrypted)"
}

# Each part runs in its own subshell with errexit in force. (Calling a function as
# `f || handler` would switch errexit off inside it, so a failed pg_dump would not stop it.)
run_once() {
  local failed=0 rc
  set +e
  (set -e; backup_db); rc=$?
  set -e
  [ "$rc" = 0 ] || { failed=1; alert "Database backup FAILED on $(hostname)"; }
  set +e
  (set -e; backup_media); rc=$?
  set -e
  [ "$rc" = 0 ] || { failed=1; alert "Media backup FAILED on $(hostname)"; }
  return "$failed"
}

case "${1:-once}" in
  once) run_once ;;
  db) backup_db ;;
  media) backup_media ;;
  loop)
    hour="${BACKUP_HOUR_UTC:-21}"
    log "scheduled daily at ${hour}:15 UTC"
    while true; do
      now=$(date -u +%s)
      next=$(date -u -d "$(date -u +%F) ${hour}:15" +%s)
      [ "$next" -le "$now" ] && next=$((next + 86400))
      sleep $((next - now))
      run_once || true
    done
    ;;
  *) die "usage: backup.sh once|db|media|loop" ;;
esac
