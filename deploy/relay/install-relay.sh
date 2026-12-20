#!/usr/bin/env bash
# Mienna Relay 一键部署脚本（Linux x86_64 systemd，默认裸 IP 自签 TLS，无需域名/CF）
# 用法：
#   默认裸 IP 自签 HTTPS（8787 端口）：
#     curl -fsSL https://raw.githubusercontent.com/Kurashift/Mienna-pc/main/deploy/relay/install-relay.sh | sudo bash
#   自定义端口（如 5015）：
#     curl -fsSL https://raw.githubusercontent.com/Kurashift/Mienna-pc/main/deploy/relay/install-relay.sh | sudo PORT=5015 bash
#   若走现有反代/Cloudflare Tunnel（关闭内置 TLS，仅监听本机回环）：
#     sudo PORT=5015 TLS=off BIND_HOST=127.0.0.1 bash install-relay.sh

set -euo pipefail

INSTALL_DIR="${INSTALL_DIR:-/opt/mienna-relay}"
DATA_DIR="${DATA_DIR:-${INSTALL_DIR}/data}"
PORT="${PORT:-8787}"
TLS="${TLS:-on}"
if [[ "${TLS}" == "off" || "${TLS}" == "0" || "${TLS}" == "false" ]]; then
  BIND_HOST="${BIND_HOST:-127.0.0.1}"
else
  BIND_HOST="${BIND_HOST:-0.0.0.0}"
fi
MAX_ROOM_MB="${MAX_ROOM_MB:-200}"
MAX_TOTAL_MB="${MAX_TOTAL_MB:-2048}"
MAX_ROOMS="${MAX_ROOMS:-500}"
RELEASE_URL="${RELEASE_URL:-https://github.com/Kurashift/Mienna-pc/releases/latest/download/mienna-relay-linux-x86_64}"
BINARY_PATH="${BINARY_PATH:-}"
PUBLIC_HOST="${PUBLIC_HOST:-}"

if [[ "$(id -u)" -ne 0 ]]; then
  echo "请使用 root 或 sudo 运行此脚本。" >&2
  exit 1
fi

if [[ -z "${PUBLIC_HOST}" && "${TLS}" != "off" ]]; then
  PUBLIC_HOST="$(curl -fsS --max-time 4 https://api.ipify.org 2>/dev/null || curl -fsS --max-time 4 https://ifconfig.me 2>/dev/null || true)"
  PUBLIC_HOST="${PUBLIC_HOST//$'\r'/}"
  PUBLIC_HOST="${PUBLIC_HOST//$'\n'/}"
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
Environment=MIENNA_RELAY_TLS=${TLS}
Environment=MIENNA_RELAY_PUBLIC_HOST=${PUBLIC_HOST}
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

if [[ "${TLS}" == "off" || "${TLS}" == "0" || "${TLS}" == "false" ]]; then
  if curl -fsS "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1; then
    echo "部署完成（反代模式）！本地健康检查通过：http://127.0.0.1:${PORT}/health"
  else
    echo "服务已启动，请用 journalctl -u mienna-relay -n 30 查看状态。" >&2
    exit 1
  fi
else
  if curl -kfsS "https://127.0.0.1:${PORT}/health" >/dev/null 2>&1; then
    PIN="$(tr -d '[:space:]' < "${DATA_DIR}/tls/pin.txt" 2>/dev/null || true)"
    HOST_SHOW="${PUBLIC_HOST:-<你的服务器IP>}"
    echo ""
    echo "================================================================"
    echo "部署完成！把下面这行地址直接复制进 Mienna PC / Mihon Vienna："
    echo ""
    echo "  https://${HOST_SHOW}:${PORT}#pin=${PIN}"
    echo ""
    echo "提示：请确保 VPS 防火墙 / 安全组已放行 TCP ${PORT} 端口。"
    echo "================================================================"
  else
    echo "服务已启动，请用 journalctl -u mienna-relay -n 30 查看状态。" >&2
    exit 1
  fi
fi
