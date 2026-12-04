#!/data/data/com.termux/files/usr/bin/sh
# Запуск bridge: локальный ssh-порт телефона -> релей -> домашний ПК.
# Все параметры берутся из config.env рядом со скриптом.
dir="$(cd "$(dirname "$0")" && pwd)"

# shellcheck disable=SC1090
. "$dir/config.env"

RELAY_URL="${RELAY_URL:-https://ssh-bridge-relay.daniilkarabutov465.workers.dev}"
[ -n "$TUNNEL_ID" ] || { echo "заполни TUNNEL_ID в $dir/config.env" >&2; exit 1; }
[ -n "$SSH_BRIDGE_MASTER" ] || { echo "заполни SSH_BRIDGE_MASTER в $dir/config.env" >&2; exit 1; }

# Статик (GOOS=linux) обычно запускается. Если устройство его не берёт —
# пробуем PIE-фолбэк (GOOS=android, требует /system/bin/linker64).
bin="$dir/bridge"
if ! "$bin" -h >/dev/null 2>&1 && [ -f "$dir/bridge-pie" ]; then
    echo "bridge не запускается, пробую PIE-фолбэк" >&2
    bin="$dir/bridge-pie"
fi

exec "$bin" \
    -relay "$RELAY_URL" \
    -tunnel "$TUNNEL_ID" \
    -master "$SSH_BRIDGE_MASTER" \
    -listen 127.0.0.1:2222
