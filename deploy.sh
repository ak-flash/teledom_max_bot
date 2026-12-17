#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"
BOT_DIR="$(pwd -P)"

SERVICE_NAME="${SERVICE_NAME:-smartyard-bot}"
SERVICE_USER="${SERVICE_USER:-${SUDO_USER:-$(id -un)}}"
NODE_BIN="${NODE_BIN:-$(command -v node || true)}"
UNIT_PATH="/etc/systemd/system/${SERVICE_NAME}.service"
CA_BUNDLE="${BOT_DIR}/certs/russian-trusted-ca.pem"

if [ "$(id -u)" -eq 0 ]; then
  SUDO=""
else
  SUDO="sudo"
fi

if [ ! -f .env ]; then
  echo "Нет файла .env — скопируйте .env.example и заполните его." >&2
  exit 1
fi

echo "==> git pull"
git pull --ff-only

echo "==> npm ci"
npm ci

echo "==> npm run build"
npm run build

if ! command -v ffmpeg >/dev/null 2>&1; then
  echo "==> ffmpeg не найден — установка"
  if command -v apt-get >/dev/null 2>&1; then
    $SUDO apt-get update
    $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y ffmpeg
  else
    echo "ffmpeg не найден — установите его вручную или задайте FFMPEG_PATH." >&2
    exit 1
  fi
else
  echo "==> ffmpeg: $(command -v ffmpeg)"
fi

if [ -z "${NODE_BIN}" ]; then
  echo "Не найден node в PATH — задайте NODE_BIN=/путь/к/node." >&2
  exit 1
fi

NEED_UNIT_WRITE=0
if [ ! -f "${UNIT_PATH}" ] && ! $SUDO systemctl cat "${SERVICE_NAME}.service" >/dev/null 2>&1; then
  NEED_UNIT_WRITE=1
elif grep -qE '^(WorkingDirectory|ExecStart)="' "${UNIT_PATH}" 2>/dev/null; then
  NEED_UNIT_WRITE=1
elif ! grep -q '^Environment=NODE_EXTRA_CA_CERTS=' "${UNIT_PATH}" 2>/dev/null; then
  NEED_UNIT_WRITE=1
fi

if [ "${NEED_UNIT_WRITE}" -eq 1 ]; then
  echo "==> создание systemd-сервиса ${SERVICE_NAME}"
  $SUDO tee "${UNIT_PATH}" >/dev/null <<EOF
[Unit]
Description=SmartYard MAX Bot
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${BOT_DIR}
ExecStart=${NODE_BIN} dist/index.js
Environment=NODE_EXTRA_CA_CERTS=${CA_BUNDLE}
Restart=always
RestartSec=5
User=${SERVICE_USER}

[Install]
WantedBy=multi-user.target
EOF
  $SUDO systemctl daemon-reload
  $SUDO systemctl enable "${SERVICE_NAME}.service"
fi

echo "==> перезапуск сервиса ${SERVICE_NAME}"
$SUDO systemctl restart "${SERVICE_NAME}.service"
$SUDO systemctl --no-pager --full status "${SERVICE_NAME}.service" | head -n 15
