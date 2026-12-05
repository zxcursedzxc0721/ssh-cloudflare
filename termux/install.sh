#!/data/data/com.termux/files/usr/bin/sh
# Установка ssh-bridge в Termux.
# Запуск из распакованного архива: sh install.sh
set -e

src="$(cd "$(dirname "$0")" && pwd)"
dst="$HOME/ssh-bridge"
umask 077

# Проверяем, что бинарник собран под архитектуру телефона (e_machine в ELF).
m="$(uname -m)"
case "$m" in
    aarch64|arm64) want=183 ;;
    armv7l|armv8l|arm) want=40 ;;
    *) want=0 ;;
esac
if [ "$want" != 0 ] && command -v od >/dev/null 2>&1; then
    set -- $(od -An -t u1 -j 18 -N 2 "$src/bridge")
    got=$(($1 + 256 * $2))
    if [ "$got" != "$want" ]; then
        echo "Ошибка: неверная архитектура: телефон $m, бинарник e_machine=$got." >&2
        echo "Возьмите архив ssh-bridge-termux-arm64 или ssh-bridge-termux-arm." >&2
        exit 1
    fi
fi

mkdir -p "$dst"
for f in agent bridge tokentool start.sh; do
    cp -f "$src/$f" "$dst/$f"
    chmod +x "$dst/$f"
done

# PIE-фолбэк (GOOS=android) для устройств, которые не запускают обычный ELF.
for f in agent-pie bridge-pie; do
    if [ -f "$src/$f" ]; then
        cp -f "$src/$f" "$dst/$f"
        chmod +x "$dst/$f"
    fi
done

if [ ! -f "$dst/config.env" ]; then
    cat > "$dst/config.env" <<'EOF'
# URL релея (Cloudflare Worker), например https://ssh-bridge-relay.<account>.workers.dev
RELAY_URL=
# id туннеля: 8-64 символа [A-Za-z0-9_-]
TUNNEL_ID=
# Временный ключ, который печатает agent при запуске.
SESSION_KEY=
# Только для старого legacy-режима (agent запущен с -session-key off).
SSH_BRIDGE_MASTER=
EOF
    chmod 600 "$dst/config.env"
    echo "Создан конфиг: $dst/config.env — заполните RELAY_URL, TUNNEL_ID и SESSION_KEY"
fi

echo "Установлено в $dst"
echo "Дальше:"
echo "  1. nano $dst/config.env   # RELAY_URL, TUNNEL_ID, SESSION_KEY"
echo "  2. sh $dst/start.sh       # запустить мост"
echo "  3. ssh -p 2222 <user>@127.0.0.1"
