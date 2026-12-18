#!/bin/bash
set -Eeuo pipefail
umask 077

if [[ ${EUID:-$(id -u)} -ne 0 ]]; then
  echo "rollback.sh must run as root" >&2
  exit 1
fi

BACKUP_DIR=${1:-}
if [[ -z "$BACKUP_DIR" && -r /var/backups/zt-auth-api/latest-deployment ]]; then
  BACKUP_DIR=$(cat /var/backups/zt-auth-api/latest-deployment)
fi
if [[ -z "$BACKUP_DIR" || ! -d "$BACKUP_DIR/rootfs" ]]; then
  echo "usage: rollback.sh /var/backups/zt-auth-api/deploy-<timestamp>" >&2
  exit 1
fi

systemctl disable --now cloudflared-zt-api.service 2>/dev/null || true
systemctl disable --now zt-auth-api.service 2>/dev/null || true

if [[ -r "$BACKUP_DIR/absent.paths" ]]; then
  while IFS= read -r target; do
    [[ -n "$target" ]] && rm -f -- "$target"
  done <"$BACKUP_DIR/absent.paths"
fi

while IFS= read -r -d '' source; do
  target=/${source#"$BACKUP_DIR/rootfs/"}
  install -d -m 0755 "$(dirname "$target")"
  cp -a -- "$source" "$target"
done < <(find "$BACKUP_DIR/rootfs" -type f -print0)

systemctl daemon-reload
for unit in zt-auth-api.service cloudflared-zt-api.service; do
  if grep -qx enabled "$BACKUP_DIR/${unit}.enabled" 2>/dev/null; then
    systemctl enable "$unit"
  fi
  if grep -qx active "$BACKUP_DIR/${unit}.active" 2>/dev/null; then
    systemctl start "$unit"
  fi
done

echo "Rollback complete. zerotier-one.service was not changed."
