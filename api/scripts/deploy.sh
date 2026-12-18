#!/bin/bash
set -Eeuo pipefail
umask 077

if [[ ${EUID:-$(id -u)} -ne 0 ]]; then
  echo "deploy.sh must run as root" >&2
  exit 1
fi

ROOT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
BACKUP_DIR=${BACKUP_DIR:-/var/backups/zt-auth-api/deploy-${STAMP}}
mkdir -p "$BACKUP_DIR/rootfs"
chmod 0700 "$BACKUP_DIR"

TARGETS=(
  /opt/zt-auth-api/zt_auth_api.py
  /opt/zt-auth-api/README.md
  /opt/zt-auth-api/api-contract.md
  /etc/zt-auth-api/config.env
  /etc/zt-auth-api/credentials/api-token
  /etc/zt-auth-api/credentials/tunnel-token
  /etc/systemd/system/zt-auth-api.service
  /etc/systemd/system/cloudflared-zt-api.service
)

for unit in zt-auth-api.service cloudflared-zt-api.service; do
  systemctl is-enabled "$unit" >"$BACKUP_DIR/${unit}.enabled" 2>&1 || true
  systemctl is-active "$unit" >"$BACKUP_DIR/${unit}.active" 2>&1 || true
done

for target in "${TARGETS[@]}"; do
  if [[ -e "$target" ]]; then
    mkdir -p "$BACKUP_DIR/rootfs$(dirname "$target")"
    cp -a "$target" "$BACKUP_DIR/rootfs$target"
  else
    printf '%s\n' "$target" >>"$BACKUP_DIR/absent.paths"
  fi
done

install -d -m 0755 /opt/zt-auth-api
install -d -m 0755 /etc/zt-auth-api
install -d -m 0700 /etc/zt-auth-api/credentials
install -m 0755 "$ROOT_DIR/src/zt_auth_api.py" /opt/zt-auth-api/zt_auth_api.py
install -m 0644 "$ROOT_DIR/README.md" /opt/zt-auth-api/README.md
install -m 0644 "$ROOT_DIR/api-contract.md" /opt/zt-auth-api/api-contract.md

if [[ ! -e /etc/zt-auth-api/config.env ]]; then
  install -m 0644 "$ROOT_DIR/deploy/config.env.example" /etc/zt-auth-api/config.env
fi
if [[ ! -s /etc/zt-auth-api/credentials/api-token ]]; then
  openssl rand -hex 32 > /etc/zt-auth-api/credentials/api-token
  chmod 0600 /etc/zt-auth-api/credentials/api-token
fi

install -m 0644 "$ROOT_DIR/deploy/zt-auth-api.service" /etc/systemd/system/zt-auth-api.service
install -m 0644 "$ROOT_DIR/deploy/cloudflared-zt-api.service" /etc/systemd/system/cloudflared-zt-api.service

systemd-analyze verify /etc/systemd/system/zt-auth-api.service
if [[ -x /usr/bin/cloudflared ]]; then
  systemd-analyze verify /etc/systemd/system/cloudflared-zt-api.service
fi

systemctl daemon-reload
systemctl enable zt-auth-api.service
systemctl restart zt-auth-api.service

if [[ -s /etc/zt-auth-api/credentials/tunnel-token ]]; then
  if [[ ! -x /usr/bin/cloudflared ]]; then
    echo "Tunnel token exists but /usr/bin/cloudflared is missing" >&2
    exit 1
  fi
  systemctl enable cloudflared-zt-api.service
  systemctl restart cloudflared-zt-api.service
fi

printf '%s\n' "$BACKUP_DIR" > /var/backups/zt-auth-api/latest-deployment
chmod -R go-rwx "$BACKUP_DIR"
echo "Deployment complete; rollback snapshot: $BACKUP_DIR"
