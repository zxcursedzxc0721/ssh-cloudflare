#!/data/data/com.termux/files/usr/bin/sh
# Запуск bridge: локальный ssh-порт телефона -> релей -> домашний ПК.
# Все параметры берутся из config.env рядом со скриптом.
dir="$(cd "$(dirname "$0")" && pwd)"

# shellcheck disable=SC1090
. "$dir/config.env"

RELAY_URL="${RELAY_URL:-https://ssh-bridge-relay.daniilkarabutov465.workers.dev}"
[ -n "$TUNNEL_ID" ] || { echo "заполни TUNNEL_ID в $dir/config.env" >&2; exit 1; }
[ -n "$SSH_BRIDGE_MASTER" ] || { echo "заполни SSH_BRIDGE_MASTER в $dir/config.env" >&2; exit 1; }

exec "$dir/bridge" \
    -relay "$RELAY_URL" \
    -tunnel "$TUNNEL_ID" \
    -master "$SSH_BRIDGE_MASTER" \
    -listen 127.0.0.1:2222
