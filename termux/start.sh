#!/data/data/com.termux/files/usr/bin/sh
# Запуск bridge: локальный ssh-клиент телефона -> релей -> agent на ПК.
# Настройки берутся из config.env рядом со скриптом.
dir="$(cd "$(dirname "$0")" && pwd)"

# shellcheck disable=SC1090
. "$dir/config.env"

[ -n "$RELAY_URL" ]  || { echo "Заполните RELAY_URL в $dir/config.env" >&2; exit 1; }
[ -n "$TUNNEL_ID" ]  || { echo "Заполните TUNNEL_ID в $dir/config.env" >&2; exit 1; }

# Не даём Android усыпить Termux, если доступен termux-wake-lock.
if command -v termux-wake-lock >/dev/null 2>&1; then
    termux-wake-lock || true
fi

# Обычный ELF (GOOS=linux) обычно работает. Если нет — PIE-фолбэк.
bin="$dir/bridge"
if ! "$bin" -h >/dev/null 2>&1 && [ -f "$dir/bridge-pie" ]; then
    echo "bridge не запускается, использую PIE-фолбэк" >&2
    bin="$dir/bridge-pie"
fi

if [ -n "$SESSION_KEY" ]; then
    exec "$bin" \
        -relay "$RELAY_URL" \
        -tunnel "$TUNNEL_ID" \
        -session-key "$SESSION_KEY" \
        -listen 127.0.0.1:2222
fi

if [ -n "$SSH_BRIDGE_MASTER" ]; then
    # Legacy: agent запущен с -session-key off.
    exec "$bin" \
        -relay "$RELAY_URL" \
        -tunnel "$TUNNEL_ID" \
        -master "$SSH_BRIDGE_MASTER" \
        -listen 127.0.0.1:2222
fi

echo "Заполните SESSION_KEY (ключ печатает agent) в $dir/config.env" >&2
echo "Для legacy-режима заполните SSH_BRIDGE_MASTER." >&2
exit 1
