#!/usr/bin/env bash
# Restore and restore drill (docs/design/backups.md, RUNBOOK).
#   restore.sh list                        list off-site and local database backups
#   restore.sh drill [file]                restore the newest (or given) backup into a scratch
#                                          database, check it, drop it (production untouched)
#   restore.sh into <database> [file]      restore into an EMPTY database you created
#   restore.sh media <bucket> <target>     copy one media bucket back from the encrypted vault
# file: a name from `list` (off-site) or a path under /backups.
# shellcheck source=lib.sh
source /usr/local/bin/lib.sh

fetch() { # name-or-path -> local decrypted dump path (in $tmp)
  local src="$1" enc="$tmp/in/backup.bin"
  mkdir -p "$tmp/in"
  if [ -f "$src" ]; then
    cp "$src" "$enc"
    [ -f "$src.sha256" ] && want="$(cat "$src.sha256")"
  else
    setup_rclone
    rclone copyto "$OFFSITE/db/$src" "$enc"
    want="$(rclone cat "$OFFSITE/db/$src.sha256" 2>/dev/null || true)"
  fi
  if [ -n "${want:-}" ]; then
    [ "$(sha256sum "$enc" | awk '{print $1}')" = "$want" ] || die "checksum mismatch for $src"
  fi
  unseal "$enc" "$tmp/db.dump" || die "cannot decrypt $src (wrong BACKUP_PASSPHRASE?)"
  pg_restore --list "$tmp/db.dump" >/dev/null
  echo "$tmp/db.dump"
}

newest() {
  if offsite_configured; then
    setup_rclone
    rclone lsf "$OFFSITE/db/daily" --include 'growistan-*.dump.bin' | sort | tail -1 | sed 's#^#daily/#'
  else
    find "$LOCAL_DIR" -name 'growistan-*.dump.bin' | sort | tail -1
  fi
}

restore_into() { # db dump
  pg_restore --no-owner --exit-on-error --single-transaction -d "$1" "$2"
}

check_db() { # db
  local tables migrations brands
  tables=$(psql -d "$1" -Atc "select count(*) from information_schema.tables where table_schema='public'")
  migrations=$(psql -d "$1" -Atc "select count(*) from schema_migrations" 2>/dev/null || echo 0)
  brands=$(psql -d "$1" -Atc "select count(*) from brands")
  log "restored: $tables tables, $migrations migrations, $brands brands"
  if [ "$tables" -lt 10 ] || [ "$migrations" -lt 1 ]; then die "restored database looks incomplete"; fi
}

need_passphrase
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
case "${1:-}" in
  list)
    if offsite_configured; then setup_rclone; rclone lsl "$OFFSITE/db" --include '*.dump.bin'; fi
    ls -l "$LOCAL_DIR"/growistan-*.dump.bin 2>/dev/null || true
    ;;
  drill)
    file="${2:-$(newest)}"
    [ -n "$file" ] || die "no backup found"
    dump="$(fetch "$file")"
    scratch="restore_drill_$(date -u +%s)"
    psql -d postgres -qc "CREATE DATABASE $scratch"
    trap 'psql -d postgres -qc "DROP DATABASE IF EXISTS $scratch" || true; rm -rf "$tmp"' EXIT
    restore_into "$scratch" "$dump"
    check_db "$scratch"
    log "restore drill OK for $file"
    ;;
  into)
    [ -n "${2:-}" ] || die "usage: restore.sh into <database> [file]"
    n=$(psql -d "$2" -Atc "select count(*) from information_schema.tables where table_schema='public'")
    [ "$n" = 0 ] || die "database $2 is not empty; create a new one"
    file="${3:-$(newest)}"
    dump="$(fetch "$file")"
    restore_into "$2" "$dump"
    check_db "$2"
    ;;
  media)
    if [ -z "${2:-}" ] || [ -z "${3:-}" ]; then die "usage: restore.sh media <bucket> <target remote:path>"; fi
    setup_rclone
    rclone copy "mediavault:current/$2" "$3" --transfers 4
    log "media bucket $2 restored to $3"
    ;;
  *) die "usage: restore.sh list | drill [file] | into <db> [file] | media <bucket> <target>" ;;
esac
