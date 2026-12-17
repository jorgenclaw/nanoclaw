#!/bin/bash
# NanoClaw + local records USB backup — runs nightly at 23:59 via cron
#
# Two tiers, because they need different retention:
#   operational — NanoClaw + channel identity/session state, written as
#                 compressed tar archives (<name>.tar.zst) inside dated
#                 snapshot folders. tar keeps ':' in file names (exFAT can't
#                 store them as folder names), permissions and symlinks in one
#                 archive file; restore is a plain `tar -xf`. Snapshots are
#                 pruned after RETENTION_DAYS — only folders named exactly
#                 YYYY-MM-DD_HH-MM, so kept snapshots are never touched.
#   records     — business/tax/personal files (jorgenclaw.ai LLC receipts
#                 etc). Single additive mirror, no --delete, never pruned
#                 by this script — a file removed locally stays backed up.
#
# No `set -e`: every source runs on its own; failures accumulate in a list,
# the run ends with a clear FINISHED-WITH-ERRORS line, exits 1, and alerts
# Scott on Signal. One bad source never stops the others, the prune, or the
# records tier.
#
# 2026-12-17: whitenoise-cli dropped from the nightly list (obsolete —
# archived upstream in August). One final copy was taken to
# backups/whitenoise-cli-final-2026-12-17.tar.zst.
#
# Env overrides (for testing): BACKUP_MOUNT.

BACKUP_MOUNT="${BACKUP_MOUNT:-/media/jorgenclaw/NanoClaw}"
PROJECT="/home/jorgenclaw/NanoClaw"
LOG="$PROJECT/logs/backup.log"
TIMESTAMP=$(date +%Y-%m-%d_%H-%M)
RETENTION_DAYS=14

# Signal failure alert (JSON-RPC daemon on the host; same shape as
# src/channels/signal.ts: method "send" with account + recipient[]).
SIGNAL_ALERT_RECIPIENT="198c1cdb-8856-4ac7-9b84-a504a0017c79"
SIGNAL_RPC_HOST="127.0.0.1"
SIGNAL_RPC_PORT="7583"
MIN_FREE_KB=$((20 * 1024 * 1024))

FAILED=()

send_signal_alert() {
  local what="$1"
  if [ ${#what} -gt 500 ]; then what="${what:0:500}..."; fi
  local msg="NanoClaw backup FAILED $(date +%Y-%m-%d): ${what}. See ~/NanoClaw/logs/backup.log"

  # The account is the bot's own phone number, not a secret credential, but
  # keep it out of the log: pull it from .env without echoing it.
  local account=""
  if [ -f "$PROJECT/.env" ]; then
    account=$(sed -nE 's/^SIGNAL_PHONE_NUMBER=//p' "$PROJECT/.env" | head -1 | tr -d "\"' ")
  fi

  local req resp rc
  if [ -n "$account" ]; then
    req=$(jq -cn --arg a "$account" --arg m "$msg" --arg r "$SIGNAL_ALERT_RECIPIENT" \
      '{jsonrpc:"2.0",method:"send",params:{account:$a,message:$m,recipient:[$r]},id:1}')
  else
    req=$(jq -cn --arg m "$msg" --arg r "$SIGNAL_ALERT_RECIPIENT" \
      '{jsonrpc:"2.0",method:"send",params:{message:$m,recipient:[$r]},id:1}')
  fi

  resp=$(printf '%s\n' "$req" | timeout 15 nc -q 2 "$SIGNAL_RPC_HOST" "$SIGNAL_RPC_PORT" 2>/dev/null)
  rc=$?
  if [ $rc -ne 0 ] || [ -z "$resp" ]; then
    echo "Signal alert COULD NOT be delivered (nc exit $rc): $msg"
  elif printf '%s' "$resp" | jq -e '.error | not' >/dev/null 2>&1; then
    echo "Signal alert sent to Scott."
  else
    echo "Signal alert REJECTED by daemon: $resp"
  fi
}

mkdir -p "$(dirname "$LOG")"

{
  echo "=== Backup started: $(date) ==="

  if [ ! -d "$BACKUP_MOUNT" ]; then
    echo "FAILURE: USB drive not mounted at $BACKUP_MOUNT"
    FAILED+=("USB drive not mounted at $BACKUP_MOUNT")
  else
    OP_DIR="$BACKUP_MOUNT/backups/$TIMESTAMP"

    # Space check: below 20 GB free, skip the new snapshot but still prune.
    avail_kb=$(df -Pk "$BACKUP_MOUNT" 2>/dev/null | awk 'NR==2 {print $4}')
    if [ -z "$avail_kb" ] || [ "$avail_kb" -lt "$MIN_FREE_KB" ]; then
      echo "FAILURE: only ${avail_kb:-?} KB free on $BACKUP_MOUNT (< 20 GB) — skipping new snapshot"
      FAILED+=("low disk space (<20 GB free)")
    elif ! mkdir -p "$OP_DIR" 2>/dev/null; then
      echo "FAILURE: mkdir failed for $OP_DIR"
      FAILED+=("mkdir failed: $OP_DIR")
    else
      # Operational tier: one compressed tar archive per source.
      # tar exit 1 = "files changed while reading" (normal for live DBs):
      # warning only. Exit 2+ = failure.
      for pair in \
        "$PROJECT/store:store" \
        "$PROJECT/groups:groups" \
        "$PROJECT/data:data" \
        "$HOME/.local/share/signal-cli:signal-cli"
      do
        src="${pair%%:*}"; name="${pair##*:}"
        if [ ! -d "$src" ]; then
          echo "FAILURE: source $name not found at $src"
          FAILED+=("$name source missing ($src)")
          continue
        fi
        tar --zstd -cf "$OP_DIR/$name.tar.zst" -C "$src" \
          --exclude=./node_modules --exclude='*/node_modules' \
          --exclude='*.sock' --exclude=./logs .
        rc=$?
        if [ $rc -eq 0 ]; then
          echo "archived $name -> $OP_DIR/$name.tar.zst ($(du -h "$OP_DIR/$name.tar.zst" | cut -f1))"
        elif [ $rc -eq 1 ]; then
          echo "WARNING: tar $name exited 1 (files changed while reading — normal for live DBs); archive kept ($(du -h "$OP_DIR/$name.tar.zst" | cut -f1))"
        else
          echo "FAILURE: tar $name exited $rc (partial archive may be at $OP_DIR/$name.tar.zst)"
          FAILED+=("$name tar exit $rc")
        fi
      done
    fi

    # Safe prune: always runs, even when a source failed. Only deletes folders
    # directly inside backups/ named exactly YYYY-MM-DD_HH-MM and older than
    # RETENTION_DAYS. Never touches pre-social-media-rename-*, whitenoise-cli-
    # final-*, or records/.
    find "$BACKUP_MOUNT/backups" -mindepth 1 -maxdepth 1 -type d \
      -regextype posix-extended -regex '.*/[0-9]{4}-[0-9]{2}-[0-9]{2}_[0-9]{2}-[0-9]{2}' \
      -mtime +"$RETENTION_DAYS" -print -exec rm -rf {} \;

    # Records tier: additive rsync mirror, no --delete, never pruned.
    RECORDS_DIR="$BACKUP_MOUNT/records"
    if ! mkdir -p "$RECORDS_DIR" 2>/dev/null; then
      echo "FAILURE: mkdir failed for $RECORDS_DIR"
      FAILED+=("mkdir failed: $RECORDS_DIR")
    else
      for pair in \
        "$HOME/Documents:Documents" \
        "$HOME/Downloads:Downloads" \
        "$HOME/Desktop:Desktop" \
        "$HOME/Pictures:Pictures" \
        "$HOME/jorgenclaw.ai:jorgenclaw.ai"
      do
        src="${pair%%:*}"; name="${pair##*:}"
        if [ ! -d "$src" ]; then
          echo "FAILURE: records source $name not found at $src"
          FAILED+=("records/$name source missing ($src)")
          continue
        fi
        rsync -a --no-links \
          --exclude='node_modules' \
          --exclude='*.sock' \
          "$src/" "$RECORDS_DIR/$name/"
        rc=$?
        if [ $rc -ne 0 ]; then
          echo "FAILURE: rsync $name exited $rc"
          FAILED+=("records/$name rsync exit $rc")
        fi
      done
    fi
  fi

  if [ ${#FAILED[@]} -eq 0 ]; then
    echo "=== Backup complete: $OP_DIR ==="
  else
    failed_joined=$(printf '%s; ' "${FAILED[@]}")
    failed_joined="${failed_joined%; }"
    echo "=== Backup FINISHED WITH ERRORS: $failed_joined ==="
    send_signal_alert "$failed_joined"
  fi
} >> "$LOG" 2>&1

if [ ${#FAILED[@]} -eq 0 ]; then
  exit 0
else
  exit 1
fi
