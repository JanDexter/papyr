#!/bin/sh
# Backups of the relay's data volume (#112). Run by the `backup` and
# `restore` services in docker-compose.yml, in a pinned Alpine image:
#
#   sh backup.sh loop             snapshot every BACKUP_INTERVAL_SECONDS, keep BACKUP_KEEP
#   sh backup.sh once             one snapshot, then exit
#   sh backup.sh restore <file>   replace /data with a snapshot (relay stopped!)
#
# Snapshots are taken while the relay runs. That is safe because of how the
# relay writes (relay/store.mjs):
#   - .snap files, and .log files on compaction, are replaced atomically
#     (write to *.tmp, then rename). tar either sees the old file or the
#     new one, never half of one. *.tmp files are not archived.
#   - .log files otherwise only grow by appends. tar copies the size it saw
#     when it opened the file, so an append racing the backup can at worst
#     leave a torn last record, which the relay drops when it loads the
#     room (as it would after a crash). That edit is then missing from the
#     backup, not corrupting it.
#   - A room's .log is archived before its .snap. Compaction writes the
#     snapshot first and the log second, so an old log next to a newer
#     snapshot is the only mix possible, and loading skips the log entries
#     the snapshot covers. The other order could pair an old snapshot with
#     a log that starts past it, which the relay would have to drop.
# A snapshot is therefore a consistent, slightly blurred point in time:
# each room as it was at some moment during the run.
#
# Logs are JSON lines, like the relay's. Room ids never appear in them.

set -eu

DATA=/data
OUT=/backups
INTERVAL="${BACKUP_INTERVAL_SECONDS:-21600}"
KEEP="${BACKUP_KEEP:-28}"
NAME_RE='^papyr-data-[0-9]{8}T[0-9]{6}Z\.tar\.gz$'

log() {
  # $1 level, $2 event, $3 message, $4 optional extra JSON fields (",...")
  printf '{"time":"%s","level":"%s","msg":"%s","event":"%s"%s}\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "$3" "$2" "${4:-}"
}

case "$INTERVAL" in ''|*[!0-9]*) log error config_error "BACKUP_INTERVAL_SECONDS must be a whole number"; exit 1 ;; esac
case "$KEEP" in ''|*[!0-9]*|0) log error config_error "BACKUP_KEEP must be a whole number of at least 1"; exit 1 ;; esac

room_files() {
  # Logs first, then snapshots: see the ordering note above.
  cd "$DATA"
  find . -maxdepth 1 -type f -name '*.log'
  find . -maxdepth 1 -type f -name '*.snap'
}

prune() {
  # Newest first by name (the timestamp sorts), drop all past KEEP.
  ls -1 "$OUT" | grep -E "$NAME_RE" | sort -r | tail -n +"$((KEEP + 1))" | while read -r old; do
    rm -f "$OUT/$old"
    log info backup_pruned "old backup removed" ",\"file\":\"$old\""
  done
}

snapshot() {
  if ! [ -w "$OUT" ]; then
    log error backup_failed "backup directory is not writable by this user; see BACKUP_UID in docs/self-hosting.md"
    return 1
  fi
  count=$(room_files | wc -l)
  if [ "$count" -eq 0 ]; then
    log info backup_skipped "no room files yet"
    return 0
  fi
  name="papyr-data-$(date -u +%Y%m%dT%H%M%SZ).tar.gz"
  # Written under a dot name and renamed when complete, so a backup that is
  # interrupted, or copied off the host mid-write, is never mistaken for a
  # finished one, and never pruned in place of one.
  partial="$OUT/.$name.partial"
  if room_files | tar -czf "$partial" -C "$DATA" -T -; then
    mv "$partial" "$OUT/$name"
    size=$(wc -c < "$OUT/$name")
    log info backup_written "backup written" ",\"file\":\"$name\",\"files\":$count,\"bytes\":$size"
    prune
  else
    rm -f "$partial"
    log error backup_failed "tar failed"
    return 1
  fi
}

restore() {
  file="${1:-}"
  if ! printf '%s' "$file" | grep -Eq "$NAME_RE"; then
    log error restore_failed "set BACKUP_FILE to a backup's file name, e.g. papyr-data-20260101T000000Z.tar.gz"
    exit 1
  fi
  if ! [ -f "$OUT/$file" ]; then
    log error restore_failed "no such backup" ",\"file\":\"$file\""
    exit 1
  fi
  # A volume first created by this container, rather than by the papyr
  # image, is owned by root, and the relay (uid 1000) could not write to
  # what we restore into it.
  if ! [ -w "$DATA" ]; then
    log error restore_failed "data volume is not writable by this user; run 'docker compose up -d papyr' once so the volume is created with the relay's owner, stop it, then restore"
    exit 1
  fi
  # Check the whole archive reads before anything is deleted.
  if ! tar -tzf "$OUT/$file" > /dev/null; then
    log error restore_failed "backup is unreadable; data left as it was" ",\"file\":\"$file\""
    exit 1
  fi
  find "$DATA" -mindepth 1 -maxdepth 1 -exec rm -rf {} +
  tar -xzf "$OUT/$file" -C "$DATA"
  count=$(find "$DATA" -maxdepth 1 -type f \( -name '*.log' -o -name '*.snap' \) | wc -l)
  log info restore_done "data volume replaced from backup" ",\"file\":\"$file\",\"files\":$count"
}

case "${1:-loop}" in
  loop)
    log info backup_start "backups every ${INTERVAL}s, keeping ${KEEP}"
    # A failed run is logged and retried next interval rather than exiting:
    # with restart: unless-stopped an exit would retry at once, in a loop.
    while :; do
      snapshot || true
      sleep "$INTERVAL"
    done
    ;;
  once) snapshot ;;
  restore) restore "${2:-${BACKUP_FILE:-}}" ;;
  *) log error usage "usage: backup.sh loop|once|restore <file>"; exit 2 ;;
esac
