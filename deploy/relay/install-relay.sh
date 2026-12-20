#!/usr/bin/env bash
# Mienna Relay 一键部署脚本（Linux x86_64 systemd）
# 用法：
#   方式 1（从 GitHub Release 下载）：
#     curl -fsSL https://raw.githubusercontent.com/Kurashift/Mienna-pc/main/deploy/relay/install-relay.sh | sudo bash
#   方式 2（安装本机已上传的二进制）：
#     sudo BINARY_PATH=./mienna-relay PORT=5015 bash install-relay.sh

set -euo pipefail

INSTALL_DIR="${INSTALL_DIR:-/opt/mienna-relay}"
DATA_DIR="${DATA_DIR:-${INSTALL_DIR}/data}"
PORT="${PORT:-8787}"
BIND_HOST="${BIND_HOST:-127.0.0.1}"
MAX_ROOM_MB="${MAX_ROOM_MB:-200}"
MAX_TOTAL_MB="${MAX_TOTAL_MB:-2048}"
MAX_ROOMS="${MAX_ROOMS:-500}"
RELEASE_URL="${RELEASE_URL:-https://github.com/Kurashift/Mienna-pc/releases/latest/download/mienna-relay-linux-x86_64}"
BINARY_PATH="${BINARY_PATH:-}"

if [[ "$(id -u)" -ne 0 ]]; then
  echo "请使用 root 或 sudo 运行此脚本。" >&2
  exit 1
fi

mkdir -p "${INSTALL_DIR}" "${DATA_DIR}"

if [[ -n "${BINARY_PATH}" && -f "${BINARY_PATH}" ]]; then
  echo "[1/3] 使用本地二进制：${BINARY_PATH}"
  install -m 0755 "${BINARY_PATH}" "${INSTALL_DIR}/mienna-relay"
else
  echo "[1/3] 下载最新 mienna-relay-linux-x86_64 ..."
  curl -fsSL "${RELEASE_URL}" -o "${INSTALL_DIR}/mienna-relay.tmp"
  chmod 0755 "${INSTALL_DIR}/mienna-relay.tmp"
  mv "${INSTALL_DIR}/mienna-relay.tmp" "${INSTALL_DIR}/mienna-relay"
fi

echo "[2/3] 写入 systemd 服务 /etc/systemd/system/mienna-relay.service ..."
cat > /etc/systemd/system/mienna-relay.service <<EOF
[Unit]
Description=Mienna Relay (Zero-Registration Sync Relay)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${INSTALL_DIR}
ExecStart=${INSTALL_DIR}/mienna-relay
Restart=always
RestartSec=3
Environment=MIENNA_RELAY_BIND=${BIND_HOST}:${PORT}
Environment=MIENNA_RELAY_DATA_DIR=${DATA_DIR}
Environment=MIENNA_RELAY_MAX_ROOM_MB=${MAX_ROOM_MB}
Environment=MIENNA_RELAY_MAX_TOTAL_MB=${MAX_TOTAL_MB}
Environment=MIENNA_RELAY_MAX_ROOMS=${MAX_ROOMS}
Environment=RUST_LOG=info

[Install]
WantedBy=multi-user.target
EOF

echo "[3/3] 启动并设置开机自启 ..."
systemctl daemon-reload
systemctl enable --now mienna-relay

sleep 1
if curl -fsS "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1; then
  echo "部署完成！健康检查通过：http://127.0.0.1:${PORT}/health"
  echo "下一步：用 Nginx / Caddy / Cloudflare Tunnel 将 HTTPS 域名反代到 http://127.0.0.1:${PORT}，并在电脑端与手机端填入该域名与自定义口令即可。"
else
  echo "服务已启动，请用 journalctl -u mienna-relay -n 30 查看状态。" >&2
  exit 1
fi
