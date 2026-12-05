#!/data/data/com.termux/files/usr/bin/sh
# Запуск клиента: локальный ssh-клиент телефона -> релей -> сервер на ПК.
# Настройки берутся из config.env рядом со скриптом.
dir="$(cd "$(dirname "$0")" && pwd)"

# shellcheck disable=SC1090
. "$dir/config.env"

[ -n "$RELAY_URL" ]      || { echo "Заполните RELAY_URL в $dir/config.env" >&2; exit 1; }
[ -n "$SSH_BRIDGE_KEY" ] || { echo "Заполните SSH_BRIDGE_KEY в $dir/config.env" >&2; exit 1; }
listen="${LISTEN_ADDR:-127.0.0.1:2222}"

# Не даём Android усыпить Termux, если доступен termux-wake-lock.
if command -v termux-wake-lock >/dev/null 2>&1; then
    termux-wake-lock || true
fi

# Обычный ELF (GOOS=linux) обычно работает. Если нет — PIE-фолбэк.
bin="$dir/client"
if ! "$bin" -h >/dev/null 2>&1 && [ -f "$dir/client-pie" ]; then
    echo "client не запускается, использую PIE-фолбэк" >&2
    bin="$dir/client-pie"
fi

exec "$bin" \
    -relay "$RELAY_URL" \
    -key "$SSH_BRIDGE_KEY" \
    -listen "$listen"
