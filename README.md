<div align="center">

# ssh-bridge

**SSH на домашний ПК без белого IP — через Cloudflare Worker и один ключ.**

[![Go](https://img.shields.io/badge/Go-1.26-00ADD8?logo=go&logoColor=white)](https://go.dev/)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![Python](https://img.shields.io/badge/Python-3.8%2B-3776AB?logo=python&logoColor=white)](https://www.python.org/)
[![License](https://img.shields.io/badge/license-MIT-green)](LICENSE)

Windows · Linux · Android/Termux

</div>

## Содержание

- [Как это работает](#как-это-работает)
- [Один ключ](#один-ключ)
- [Быстрый старт](#быстрый-старт)
- [Флаги и переменные](#флаги-и-переменные)
- [Termux](#termux)
- [Python-версия](#python-версия)
- [Сборка](#сборка)
- [Протокол](#протокол)
- [Безопасность](#безопасность)
- [Структура репозитория](#структура-репозитория)

## Как это работает

Домашний ПК и клиентская машина сами открывают исходящие WebSocket-соединения
к Cloudflare Worker. Релей сводит их в пару по `tunnel_id`, а поверх одного
WebSocket работает yamux: каждое SSH/scp-подключение становится отдельным
потоком. Входящие порты и публичный IP не нужны.

```text
[ssh -p 2222] ──► [client] ═══ wss ═══► [Cloudflare Worker → Durable Object] ═══ wss ═══► [server] ──► 127.0.0.1:22
```

```mermaid
sequenceDiagram
    participant S as server (домашний ПК)
    participant R as Cloudflare relay
    participant C as client (машина подключения)

    S->>R: WSS /t/tunnel_id, hello role=server key=...
    R-->>S: ok
    C->>R: WSS /t/tunnel_id, hello role=client key=...
    R-->>C: ok
    R-->>S: paired
    R-->>C: paired
    C->>S: yamux-поток (SSH)
    S->>S: TCP 127.0.0.1:22
```

- `server` запускается на домашнем ПК и дозванивается до локального `sshd`.
- `client` запускается там, откуда вы подключаетесь, и слушает
  `127.0.0.1:2222`.
- Один WebSocket тянет сколько угодно параллельных SSH/scp-сессий.
- При обрыве сети обе стороны переподключаются с backoff и джиттером.

## Один ключ

Никаких `master`, `token` и `session key`. Есть один ключ — 64 hex-символа
(32 случайных байта). Он одновременно:

1. задаёт `tunnel_id`:
   `hex(SHA-256("ssh-bridge:tunnel:v2:" + key))[:32]`;
2. является общим секретом, который предъявляют релею `server` и `client`.

Один и тот же ключ указывается на обеих сторонах. Релей не хранит ключи и
сессии: он проверяет, что ключ из `hello` соответствует `tunnel_id` из URL.
Пока сервер выключен, клиент просто не может получить пару.

> Это несовместимо со старыми сборками `agent`/`bridge` и флагами
> `-master`/`-token`/`-session-key`. Они удалены.

## Быстрый старт

### 1. Задеплоить релей

```bash
cd relay
npm install
npx wrangler deploy
```

Wrangler покажет URL вида
`https://ssh-bridge-relay.<account>.workers.dev`. Проверка:

```bash
curl https://ssh-bridge-relay.<account>.workers.dev/health
# ssh-bridge relay ok
```

Секреты релею не нужны. Если вы обновляетесь со старой версии, старый секрет
`AUTH_TOKEN` можно удалить:

```bash
npx wrangler secret delete AUTH_TOKEN
```

### 2. Сгенерировать ключ

Linux/macOS/Termux:

```bash
openssl rand -hex 32
```

Windows PowerShell:

```powershell
$b = New-Object byte[] 32
$rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
$rng.GetBytes($b)
($b | ForEach-Object { $_.ToString("x2") }) -join ""
```

Сохраните ключ в надёжном месте. Он должен быть одинаковым на ПК и на клиенте.

### 3. Запустить сервер на домашнем ПК

```powershell
bin\server.exe -relay https://ssh-bridge-relay.<account>.workers.dev `
               -key <64_HEX> `
               -target 127.0.0.1:22
```

В логе будет `server: relay=... tunnel=<id> target=...`. Порт `22` должен быть
доступен локально (стандартный Windows OpenSSH Server или Linux `sshd`).

### 4. Запустить клиент на машине подключения

```powershell
bin\client.exe -relay https://ssh-bridge-relay.<account>.workers.dev `
               -key <64_HEX> `
               -listen 127.0.0.1:2222
```

В другом терминале:

```bash
ssh -p 2222 <user>@127.0.0.1
```

`client` можно держать запущенным постоянно: слушатель не закрывается при
обрыве туннеля, новые SSH-подключения ждут готовности до `-wait`.

## Флаги и переменные

| Флаг | Переменная | По умолчанию | Где |
|---|---|---|---|
| `-relay` | `RELAY_URL` | `http://127.0.0.1:8787` | `server`, `client` |
| `-key` | `SSH_BRIDGE_KEY` | — (обязательно) | `server`, `client` |
| `-target` | `SSHD_TARGET` | `127.0.0.1:22` | `server` |
| `-listen` | `LISTEN_ADDR` | `127.0.0.1:2222` | `client` |
| `-wait` | — | `15s` | `client` |

Ключ можно не передавать в командной строке, а положить в переменную
окружения — так он не попадёт в историю shell и список процессов:

```powershell
$env:SSH_BRIDGE_KEY = "<64_HEX>"
bin\server.exe -relay https://...
```

## Termux

В релизе есть готовые архивы для Android:

- `dist/ssh-bridge-termux-arm64.tar.gz` — большинство телефонов;
- `dist/ssh-bridge-termux-arm.tar.gz` — старые armv7.

```bash
tar -xzf ssh-bridge-termux-arm64.tar.gz
cd ssh-bridge-termux-arm64
sh install.sh
nano ~/ssh-bridge/config.env   # RELAY_URL и SSH_BRIDGE_KEY
sh ~/ssh-bridge/start.sh
ssh -p 2222 <user>@127.0.0.1
```

`install.sh` кладёт бинарники в `~/ssh-bridge`, создаёт `config.env` с правами
`600` и проверяет архитектуру. `start.sh` использует `client` (или
`client-pie`, если обычный ELF не запускается) и включает
`termux-wake-lock`, если он доступен.

Пакет содержит и `server`: им можно открыть доступ к самому Termux-sshd
(порт `8022`):

```bash
pkg install openssh && sshd
~/ssh-bridge/server -relay "$RELAY_URL" -key "$SSH_BRIDGE_KEY" -target 127.0.0.1:8022
```

## Python-версия

`python/ssh_bridge.py` — один файл, только стандартная библиотека (pip не
нужен). Команды и флаги совпадают с Go-версией:

```bash
python python/ssh_bridge.py server -relay https://... -key <64_HEX>
python python/ssh_bridge.py client -relay https://... -key <64_HEX> -listen 127.0.0.1:2222
```

В Termux: `pkg install python`, скопировать файл и запускать `client` с тем же
ключом.

## Сборка

Нужен Go 1.26+:

```bash
go build -trimpath -ldflags "-s -w" -o bin/server ./cmd/server
go build -trimpath -ldflags "-s -w" -o bin/client ./cmd/client
```

Полная кросс-сборка (Windows, linux/arm64, linux/arm, android/arm64 PIE) и
упаковка Termux-архивов с SHA-256:

```powershell
powershell -ExecutionPolicy Bypass -File .\build.ps1
```

Проверки:

```bash
go vet ./...
go test ./...
cd relay && npm run typecheck
python -m py_compile python/ssh_bridge.py
```

## Протокол

- `WS /t/<tunnel_id>` — туннель. `tunnel_id` — 32 hex-символа, выводится из
  ключа. Релей принимает `tunnel_id` длиной 8–64 символа `[A-Za-z0-9_-]`.
- Первый текстовый кадр — `hello`:

```json
{"v":2,"role":"server","key":"<64 hex>"}
{"v":2,"role":"client","key":"<64 hex>"}
```

- Релей проверяет ключ, отвечает `{"v":2,"ok":true}` и при появлении второй
  стороны отправляет `{"v":2,"event":"paired"}`.
- Бинарные кадры после `paired` — байты yamux/SSH. Текстовый `{"v":2,"ping":true}`
  получает `{"v":2,"pong":true}`.
- Повторное подключение той же роли вытесняет старый сокет (`4410`).
- Коды закрытия: `4400` протокол, `4401` неверный ключ, `4402` нет пары,
  `4403` пир пропал, `4410` заменён новым подключением.

## Безопасность

- Ключ — это capability: кто знает ключ, тот может подключиться к туннелю.
  Обращайтесь с ним как с приватным SSH-ключом.
- Релей видит ключ в `hello` по WSS. Используйте свой Cloudflare Worker, если
  не доверяете посреднику.
- `client` слушает `127.0.0.1`, а не `0.0.0.0`. SSH-порт наружу не открывается.
- Включайте вход по SSH-ключам и отключайте пароли на целевом ПК.
- Смена ключа создаёт новый `tunnel_id`; старый ключ больше не подходит.
- Не коммитьте `config.env`, `.dev.vars` и команды с `-key`.

## Структура репозитория

```text
ssh-bridge/
├── cmd/
│   ├── server/             # домашний ПК: WS + yamux server → sshd
│   └── client/             # машина подключения: TCP listener + yamux client
├── internal/
│   ├── protocol/           # hello/control, версия и коды закрытия
│   ├── relayclient/        # WS-клиент релея, URL и ключ
│   ├── tunnelkey/          # ключ, tunnel_id, генерация
│   ├── wstransport/        # WS ↔ yamux byte stream
│   └── reconnect/          # backoff + jitter
├── relay/
│   ├── src/index.ts        # Worker: /health и /t/<tunnel_id>
│   ├── src/tunnel.ts       # Durable Object: пары, takeover, лимиты
│   └── src/auth.ts         # проверка ключа и вывод tunnel_id
├── python/ssh_bridge.py    # stdlib-only Python client/server
├── termux/                 # install.sh, start.sh, README.txt
├── build.ps1               # кросс-сборка и Termux-архивы
└── .github/workflows/ci.yml
```

## Лицензия

[MIT](LICENSE) © 2026 ssh-bridge contributors
