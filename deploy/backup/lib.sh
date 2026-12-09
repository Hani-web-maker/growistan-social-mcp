#!/usr/bin/env bash
# Shared settings for backup.sh / restore.sh. Every secret comes from the environment (.env on
# the server); nothing is written to disk unencrypted except the dump while it is being made,
# inside the container's private temp dir. All encryption is rclone "crypt" (XSalsa20-Poly1305
# per 64 KiB block, keys from scrypt over BACKUP_PASSPHRASE): one tool, authenticated, so a
# tampered or truncated file fails to decrypt instead of restoring garbage.
# shellcheck disable=SC2034 # settings used by the scripts that source this file
set -euo pipefail
umask 077

: "${PGHOST:=postgres}" "${PGUSER:=growistan}" "${PGDATABASE:=growistan}"
export PGHOST PGUSER PGDATABASE
LOCAL_DIR="${BACKUP_LOCAL_DIR:-/backups}"
LOCAL_KEEP_DAYS="${BACKUP_LOCAL_KEEP_DAYS:-7}"
DAILY_KEEP_DAYS="${BACKUP_DAILY_KEEP_DAYS:-30}"
MONTHLY_KEEP_DAYS="${BACKUP_MONTHLY_KEEP_DAYS:-365}"
MEDIA_DELETED_KEEP_DAYS="${BACKUP_MEDIA_DELETED_KEEP_DAYS:-30}"

log() { printf '%s backup: %s\n' "$(date -u +%FT%TZ)" "$*" >&2; }
die() { log "ERROR: $*"; exit 1; }

need_passphrase() {
  [ -n "${BACKUP_PASSPHRASE:-}" ] || die "BACKUP_PASSPHRASE is not set (see docs/ACTIONS-FOR-HANZALA.md)"
  [ "${#BACKUP_PASSPHRASE}" -ge 24 ] || die "BACKUP_PASSPHRASE is too short (use openssl rand -base64 32)"
  export RCLONE_CONFIG=/dev/null
  CRYPT_PW="$(rclone obscure "$BACKUP_PASSPHRASE")"
  CRYPT_SALT="$(rclone obscure "salt:$BACKUP_PASSPHRASE")"
}

# crypt_remote NAME PATH: an rclone crypt remote named NAME over PATH (any rclone path).
# names=on also encrypts file names (media); off keeps names readable and adds ".bin" (dumps).
crypt_remote() { # name path names(on|off)
  local n
  n="$(printf '%s' "$1" | tr '[:lower:]' '[:upper:]')"
  export "RCLONE_CONFIG_${n}_TYPE=crypt" "RCLONE_CONFIG_${n}_REMOTE=$2" \
    "RCLONE_CONFIG_${n}_PASSWORD=$CRYPT_PW" "RCLONE_CONFIG_${n}_PASSWORD2=$CRYPT_SALT"
  if [ "${3:-on}" = off ]; then
    export "RCLONE_CONFIG_${n}_FILENAME_ENCRYPTION=off" "RCLONE_CONFIG_${n}_DIRECTORY_NAME_ENCRYPTION=false"
  fi
}

# Off-site remote, configured entirely through rclone's environment variables (no config file).
# BACKUP_S3_* point at any S3-compatible store; BACKUP_REMOTE=/some/dir (a plain path) is for drills and CI.
offsite_configured() { [ -n "${BACKUP_REMOTE:-}" ] || [ -n "${BACKUP_S3_ENDPOINT:-}" ]; }
setup_rclone() {
  if [ -n "${BACKUP_S3_ENDPOINT:-}" ]; then
    export RCLONE_CONFIG_OFFSITE_TYPE=s3
    export RCLONE_CONFIG_OFFSITE_PROVIDER="${BACKUP_S3_PROVIDER:-Other}"
    export RCLONE_CONFIG_OFFSITE_ENDPOINT="$BACKUP_S3_ENDPOINT"
    export RCLONE_CONFIG_OFFSITE_REGION="${BACKUP_S3_REGION:-auto}"
    export RCLONE_CONFIG_OFFSITE_ACCESS_KEY_ID="${BACKUP_S3_ACCESS_KEY_ID:?BACKUP_S3_ACCESS_KEY_ID}"
    export RCLONE_CONFIG_OFFSITE_SECRET_ACCESS_KEY="${BACKUP_S3_SECRET_ACCESS_KEY:?BACKUP_S3_SECRET_ACCESS_KEY}"
    export RCLONE_CONFIG_OFFSITE_NO_CHECK_BUCKET=true
    OFFSITE="offsite:${BACKUP_S3_BUCKET:?BACKUP_S3_BUCKET}"
  else
    OFFSITE="${BACKUP_REMOTE:-}"
  fi
  # Media goes through a crypt remote with names encrypted too, so the off-site provider never
  # sees client files or their names.
  if [ -n "$OFFSITE" ]; then crypt_remote mediavault "$OFFSITE/media" on; fi
  # The local object store (Garage), read with a read-only key (install.sh creates it).
  if [ -n "${BACKUP_SOURCE_ACCESS_KEY_ID:-}" ]; then
    export RCLONE_CONFIG_GARAGE_TYPE=s3
    export RCLONE_CONFIG_GARAGE_PROVIDER=Other
    export RCLONE_CONFIG_GARAGE_ENDPOINT="${S3_ENDPOINT:-http://garage:3900}"
    export RCLONE_CONFIG_GARAGE_REGION="${S3_REGION:-garage}"
    export RCLONE_CONFIG_GARAGE_ACCESS_KEY_ID="$BACKUP_SOURCE_ACCESS_KEY_ID"
    export RCLONE_CONFIG_GARAGE_SECRET_ACCESS_KEY="${BACKUP_SOURCE_SECRET_ACCESS_KEY:?BACKUP_SOURCE_SECRET_ACCESS_KEY}"
    export RCLONE_CONFIG_GARAGE_FORCE_PATH_STYLE=true
  fi
  # Restores only: a writable Garage remote, from a key passed for that one run (RUNBOOK).
  if [ -n "${RESTORE_S3_ACCESS_KEY_ID:-}" ]; then
    export RCLONE_CONFIG_GARAGERW_TYPE=s3 RCLONE_CONFIG_GARAGERW_PROVIDER=Other
    export RCLONE_CONFIG_GARAGERW_ENDPOINT="${S3_ENDPOINT:-http://garage:3900}"
    export RCLONE_CONFIG_GARAGERW_REGION="${S3_REGION:-garage}" RCLONE_CONFIG_GARAGERW_FORCE_PATH_STYLE=true
    export RCLONE_CONFIG_GARAGERW_ACCESS_KEY_ID="$RESTORE_S3_ACCESS_KEY_ID"
    export RCLONE_CONFIG_GARAGERW_SECRET_ACCESS_KEY="${RESTORE_S3_SECRET_ACCESS_KEY:?RESTORE_S3_SECRET_ACCESS_KEY}"
  fi
}

# seal FILE DIR NAME -> DIR/NAME.bin (encrypted).   unseal DIR/NAME.bin OUT -> plaintext.
seal() {
  crypt_remote seal "$2" off
  rclone copyto "$1" "seal:$3"
}
unseal() {
  crypt_remote unseal "$(dirname "$1")" off
  rclone copyto "unseal:$(basename "$1" .bin)" "$2"
}
