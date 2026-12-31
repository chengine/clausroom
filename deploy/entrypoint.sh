#!/bin/sh
# Container entrypoint: drops root, then runs the server. When BACKUP_BUCKET is
# set, it also restores a lost disk from the bucket and backs up continuously:
# the database through Litestream (about a second behind), files every minute.
set -eu

if [ "$(id -u)" = 0 ]; then
  # Hosts such as Render mount /data owned by root.
  chown clausroom:clausroom /data
  HOME=/home/clausroom
  export HOME
  exec setpriv --reuid=clausroom --regid=clausroom --init-groups --no-new-privs "$0" "$@"
fi

if [ -z "${BACKUP_BUCKET:-}" ]; then
  exec "$@"
fi

: "${BACKUP_ENDPOINT:?}" "${BACKUP_ACCESS_KEY_ID:?}" "${BACKUP_SECRET_ACCESS_KEY:?}"

export RCLONE_CONFIG_BACKUP_TYPE=s3 \
  RCLONE_CONFIG_BACKUP_PROVIDER=Other \
  RCLONE_CONFIG_BACKUP_ENDPOINT="$BACKUP_ENDPOINT" \
  RCLONE_CONFIG_BACKUP_REGION=auto \
  RCLONE_CONFIG_BACKUP_NO_CHECK_BUCKET=true \
  RCLONE_CONFIG_BACKUP_ACCESS_KEY_ID="$BACKUP_ACCESS_KEY_ID" \
  RCLONE_CONFIG_BACKUP_SECRET_ACCESS_KEY="$BACKUP_SECRET_ACCESS_KEY"
files="backup:$BACKUP_BUCKET/files"

if [ ! -e "$AGENT_ROOM_DB" ]; then
  echo "[clausroom] no database on disk; restoring the latest backup if there is one"
  # Any failure here stops the start: an empty server must never replace a real one.
  litestream restore -if-replica-exists "$AGENT_ROOM_DB"
  rclone copy "$files" "$AGENT_ROOM_ARTIFACT_DIR"
fi
mkdir -p "$AGENT_ROOM_ARTIFACT_DIR"

# copy, not sync: losing the disk must not delete the backup. Old files leave
# through the bucket's lifecycle rule (see docs/HOSTING.md).
(
  age=100y
  while :; do
    if rclone copy --no-traverse --max-age "$age" "$AGENT_ROOM_ARTIFACT_DIR" "$files"; then
      age=1h
    else
      echo "[clausroom] file backup failed; retrying in a minute" >&2
      age=100y
    fi
    sleep 60
  done
) &

exec litestream replicate -exec "$*"
