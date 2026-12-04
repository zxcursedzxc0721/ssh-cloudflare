#!/data/data/com.termux/files/usr/bin/sh
# Установка бинарников ssh-bridge в Termux.
# Запускать из распакованного каталога пакета: sh install.sh
set -e

src="$(cd "$(dirname "$0")" && pwd)"
dst="$HOME/ssh-bridge"

# Проверка, что пакет под архитектуру телефона (e_machine в ELF-заголовке).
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
        echo "Архитектура не совпадает: телефон $m, пакет e_machine=$got." >&2
        echo "Нужен другой пакет: ssh-bridge-termux-arm64 или ssh-bridge-termux-arm." >&2
        exit 1
    fi
fi

mkdir -p "$dst"
for f in agent bridge tokentool start.sh; do
    cp -f "$src/$f" "$dst/$f"
    chmod +x "$dst/$f"
done

# PIE-фолбэк (GOOS=android): есть не во всех пакетах (только arm64).
for f in agent-pie bridge-pie; do
    if [ -f "$src/$f" ]; then
        cp -f "$src/$f" "$dst/$f"
        chmod +x "$dst/$f"
    fi
done

if [ ! -f "$dst/config.env" ]; then
    cat > "$dst/config.env" <<'EOF'
# Адрес релея (Cloudflare Worker)
RELAY_URL=https://ssh-bridge-relay.daniilkarabutov465.workers.dev
# id туннеля: 8-64 символа [A-Za-z0-9_-]
TUNNEL_ID=
# Мастер-токен (HMAC) - релей сам выведет токен туннеля из него
SSH_BRIDGE_MASTER=
EOF
    echo "Создан шаблон: $dst/config.env - заполни TUNNEL_ID и SSH_BRIDGE_MASTER"
fi

echo "Установлено в $dst"
echo "Дальше:"
echo "  1. nano $dst/config.env   # заполнить TUNNEL_ID и SSH_BRIDGE_MASTER"
echo "  2. sh $dst/start.sh       # поднять мост"
echo "  3. ssh -p 2222 юзер@127.0.0.1"
