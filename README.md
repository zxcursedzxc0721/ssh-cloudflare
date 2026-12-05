<div align="center">

# ssh-bridge

**SSH к компьютеру без белого IP — через Cloudflare Workers.**

Оба конца сами открывают исходящее WebSocket-соединение, поэтому ни на одной
из машин не нужен проброс портов, белый IP или VPN.

[![Go](https://img.shields.io/badge/Go-1.26-00ADD8?logo=go&logoColor=white)](https://go.dev)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com)
[![Python](https://img.shields.io/badge/Python-3.8%2B-3776AB?logo=python&logoColor=white)](https://python.org)
[![License](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20Linux%20%7C%20Termux-lightgrey)]()

</div>

---

## Содержание

- [Возможности](#возможности)
- [Как это работает](#как-это-работает)
- [Компоненты](#компоненты)
- [Быстрый старт](#быстрый-старт)
- [Временный ключ сессии](#временный-ключ-сессии)
- [Конфигурация](#конфигурация)
- [Android / Termux](#android--termux)
- [Python-клиент](#python-клиент)
- [Сборка из исходников](#сборка-из-исходников)
- [Протокол](#протокол)
- [Безопасность](#безопасность)
- [Структура репозитория](#структура-репозитория)
- [Лицензия](#лицензия)

## Возможности

- **Работает за NAT и мобильным оператором** — оба клиента подключаются к релею
  исходящим `wss://`, входящие порты не нужны.
- **Настоящий SSH** — трафик идёт end-to-end между `ssh` и `sshd`; релей видит
  только шифротекст SSH.
- **Мультиплексирование** — несколько параллельных `ssh`/`scp` сессий идут через
  одно WebSocket-соединение благодаря [yamux](https://github.com/hashicorp/yamux).
- **Временный ключ** — агент при запуске печатает session key. Пока ПК работает,
  ключ действует; остановили агент — ключ перестал работать.
- **Автовосстановление** — экспоненциальный backoff с джиттером (1s → 30s),
  повторное подключение вытесняет «зомби»-сокет на релее.
- **Три способа запуска** — Go-бинарники для Windows/Linux/Android, Python-клиент
  на одной стандартной библиотеке и собственный релей на Cloudflare.
- **Бесплатный хостинг релея** — Cloudflare Workers Free + Durable Objects.

## Как это работает

```
[ssh -p 2222] ──► [bridge] ═══ wss ═══► [Cloudflare Worker → Durable Object] ═══ wss ═══► [agent] ──► 127.0.0.1:22
   ваша машина                          (видит только шифротекст SSH)                    домашний ПК        (sshd)
       └────────────────────── один WS с yamux: N параллельных SSH-потоков ──────────────────────┘
```

1. `agent` на домашнем ПК и `bridge` на машине подключения открывают по одному
   исходящему WebSocket к релею.
2. Релей склеивает их в пару по `tunnel_id` (Durable Object — по одному на туннель).
3. Поверх WebSocket поднимается yamux: каждое TCP-подключение к `bridge` становится
   отдельным потоком, который `agent` превращает в соединение с локальным `sshd`.

```mermaid
sequenceDiagram
    participant U as ssh
    participant B as bridge
    participant R as Cloudflare Relay
    participant A as agent
    participant D as sshd

    A->>R: WSS /t/<tunnel_id> + hello(role=agent, owner token, session token)
    R-->>A: ok; хеш session token сохранён
    B->>R: WSS /t/<tunnel_id> + hello(role=client, session token)
    R-->>B: ok
    R-->>A: paired
    R-->>B: paired
    U->>B: TCP 127.0.0.1:2222
    B->>A: yamux stream
    A->>D: TCP 127.0.0.1:22
    D-->>U: SSH-сессия (сквозное шифрование)
```

## Компоненты

| Каталог | Что это | Язык |
|---|---|---|
| `relay/` | Релей на Cloudflare Workers + Durable Object: принимает WebSocket обоих концов и склеивает их в пару | TypeScript |
| `cmd/agent` | На домашнем ПК. Постоянное WS + yamux-сервер; каждый поток — дозвон до локального `sshd` | Go |
| `cmd/bridge` | На машине подключения. Слушает `127.0.0.1:2222`, держит WS + yamux-клиент; каждое TCP-подключение = yamux-поток | Go |
| `cmd/tokentool` | Выводит owner-токен туннеля из owner-секрета (HMAC-SHA256) | Go |
| `internal/protocol` | Кадры протокола: JSON-служебные + бинарные = данные SSH | Go |
| `internal/relayclient` | WS-клиент релея: handshake, проверка URL/tunnel id | Go |
| `internal/sessionkey` | Генерация временного ключа и вывод session-токена | Go |
| `internal/wstransport` | Адаптер WebSocket → `io.ReadWriteCloser` для yamux | Go |
| `internal/reconnect` | Backoff с джиттером (1s → 30s, ±50%) | Go |
| `python/ssh_bridge.py` | Клиент одной строкой: `agent` / `bridge` / `token` — полная замена Go-бинарников, только stdlib (WS + yamux с нуля) | Python |
| `termux/` | `install.sh`, `start.sh`, `README.txt` для установки на телефон | Shell |

## Быстрый старт

### Требования

- **Релей:** Node.js 20+ и аккаунт Cloudflare (`npx wrangler login`).
- **Клиенты:** Go 1.26+ для сборки либо готовые бинарники из `bin/`.
- **Целевой ПК:** запущенный OpenSSH Server.

### 1. Развернуть релей

```powershell
cd relay
npx wrangler login      # однократно
npx wrangler deploy     # → https://ssh-bridge-relay.<account>.workers.dev
```

Задайте owner-секрет (Cloudflare Worker secret; в репозиторий он не попадает).
Это долгоживущий секрет **только для релея и агента**, bridge он не нужен:

```powershell
# криптостойкий случайный секрет (64 hex-символа)
$rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
$bytes = New-Object byte[] 32
$rng.GetBytes($bytes)
$master = -join ($bytes | ForEach-Object { $_.ToString("x2") })
$rng.Dispose()
$master | npx wrangler secret put AUTH_TOKEN
```

На Linux/macOS то же самое: `openssl rand -hex 32`.

Локальная разработка: `npx wrangler dev` (порт `8787`), owner-секрет — в
`relay/.dev.vars` (`AUTH_TOKEN=...`). Без `AUTH_TOKEN` релей отвечает `503` и
закрывает hello кодом `1011`: конфигурация «fail closed», а не «пускаем всех».

### 2. Выбрать `tunnel_id`

`tunnel_id` — это «номер комнаты», он обязан совпадать у `agent` и `bridge`.
Допустимы `[A-Za-z0-9_-]`, **8–64 символа** (`myhome01`, `office-pc`).

### 3. Запустить агент — на домашнем ПК

```powershell
bin\agent.exe -relay https://ssh-bridge-relay.<account>.workers.dev `
              -tunnel myhome01 -master <OWNER_SECRET> -target 127.0.0.1:22
```

Агент сам сгенерирует временный ключ и напечатает готовую команду для bridge:

```text
agent: session key: 3sJ8xQ...
agent: на клиенте: -tunnel myhome01 -session-key 3sJ8xQ...
```

Ключ действует, пока агент запущен и поддерживает heartbeat. Перезапустили
агент — появится новый ключ. Если нужен постоянный ключ, задайте свой:
`-session-key "мой-длинный-ключ"` (минимум 12 символов).

### 4. Запустить bridge — на машине подключения

```powershell
bin\bridge.exe -relay https://ssh-bridge-relay.<account>.workers.dev `
               -tunnel myhome01 -session-key 3sJ8xQ... -listen 127.0.0.1:2222
```

Owner-секрет (`-master`) на bridge больше не нужен: он есть только у агента.
Старый режим `-master`/`-token` сохранён для совместимости (см. ниже).

### 5. Подключиться

```powershell
ssh -p 2222 <user>@127.0.0.1
```

Можно открывать сколько угодно `ssh`/`scp` одновременно — они пойдут через
один WebSocket. Переподключения автоматические: слушатель `bridge` не закрывается.

> **Пароли?** Рекомендуется вход по ключам. На Windows-ПК пользователь из группы
> «Администраторы» читает ключи из `C:\ProgramData\ssh\administrators_authorized_keys`,
> а не из `~/.ssh/authorized_keys`.

## Временный ключ сессии

```
agent (домашний ПК)                         relay                         bridge (клиент)
owner secret ──HMAC(tunnel)──► owner token ──► проверка владельца
session key ──HMAC("session:"+tunnel)──► session token ──► SHA-256(token)
                                                          хранится в DO
                                                          + TTL 90s
                                  session key ──────────► SHA-256 == сохранённый?
```

- **Owner-секрет** (`AUTH_TOKEN`) — долгоживущий. Он нужен только релею и агенту,
  чтобы никто посторонний не мог занять чужой `tunnel_id`.
- **Session key** — временный. Агент печатает его при старте; bridge передаёт его
  в `-session-key`. Релей хранит только `SHA-256` от производного токена.
- **Пока агент жив** — он раз в 20 секунд шлёт heartbeat, релей продлевает TTL.
- **Агент остановлен / пропал** — релей удаляет сессию, bridge получает
  `peer_closed`/`4402` и переподключается. Старый ключ больше не работает.
- **`-session-key`** на агенте: `auto` (по умолчанию), `ask` (спросить в
  терминале), своё значение (минимум 12 символов) или `off` (legacy).
- **`-session-key`** на bridge: только явное значение или `ask`; `auto` запрещён.

Legacy-режим (для старых сборок): агент запускается с `-session-key off`, а
bridge — с `-master <OWNER_SECRET>` или `-token <owner-token>`. В этом режиме
ключ не привязан к жизни процесса, поэтому новый режим безопаснее.

## Конфигурация

Все флаги имеют env-аналоги (удобно для служб и Termux).

| Флаг | Env | По умолчанию | Команда |
|---|---|---|---|
| `-relay` | `RELAY_URL` | `http://127.0.0.1:8787` | `agent`, `bridge` |
| `-tunnel` | `TUNNEL_ID` | — | `agent`, `bridge` |
| `-session-key` | `SESSION_KEY` | `auto` у agent, пусто у bridge | `agent`, `bridge` |
| `-token` | `RELAY_TOKEN` | — | `agent`, `bridge` (legacy) |
| `-master` | `SSH_BRIDGE_MASTER` | — | `agent`, `bridge` (legacy) |
| `-target` | `SSHD_TARGET` | `127.0.0.1:22` | `agent` |
| `-listen` | `LISTEN_ADDR` | `127.0.0.1:2222` | `bridge` |
| `-wait` | — | `15s` | `bridge` |

- В новом режиме bridge использует **только** `-session-key`; owner-секрет на
  клиенте не нужен.
- `-relay` принимает и `http(s)://`, и `ws(s)://`.
- `-wait` — сколько ждать готовности туннеля на одно входящее TCP-подключение.
- `-master` и `-token` — альтернативы для legacy-режима; если заданы оба,
  приоритет у `-master`.

## Android / Termux

Готовые бинарники собираются кросс-компиляцией (CGO off, статический ELF,
совместим с bionic в Termux):

```powershell
.\build.ps1
# → dist/ssh-bridge-termux-arm64.tar.gz   (большинство телефонов)
# → dist/ssh-bridge-termux-arm.tar.gz     (старые armv7)
```

На телефоне (Termux из [F-Droid](https://f-droid.org/packages/com.termux/), не из Play Store):

```sh
pkg install openssh
cd ~/storage/download
tar -xzf ssh-bridge-termux-arm64.tar.gz
cd ssh-bridge-termux-arm64
sh install.sh                 # кладёт в ~/ssh-bridge, пишет config.env
nano ~/ssh-bridge/config.env  # RELAY_URL, TUNNEL_ID, SESSION_KEY
sh ~/ssh-bridge/start.sh      # поднять мост в отдельной сессии Termux
ssh -p 2222 <user>@127.0.0.1  # ssh с телефона на домашний ПК
```

- `SESSION_KEY` — ключ, который напечатал agent. `RELAY_URL` и `TUNNEL_ID`
  заполняются вручную; личный URL в скриптах больше не зашит.
- Пакет содержит и `agent` — им можно открыть доступ к самому телефону
  (`termux/sshd` слушает `8022`), см. `termux/README.txt`.
- Чтобы Android не усыплял Termux: `termux-wake-lock` и «Батарея → Termux →
  Без ограничений». `start.sh` вызывает wake-lock автоматически, если команда есть.
- Если статический бинарник не запускается, в пакете есть PIE-фолбэк:
  `bridge-pie` / `agent-pie` (только arm64).

## Python-клиент

`python/ssh_bridge.py` — один файл, только стандартная библиотека (pip не нужен):
WebSocket (RFC 6455) и yamux реализованы с нуля и бинарно совместимы с Go-версией.
Можно смешивать стороны: Go-агент ↔ Python-мост и наоборот.

```powershell
python python\ssh_bridge.py agent  -relay <URL> -tunnel myhome01 -master <OWNER_SECRET> -target 127.0.0.1:22
# агент напечатает session key; дальше:
python python\ssh_bridge.py bridge -relay <URL> -tunnel myhome01 -session-key <KEY> -listen 127.0.0.1:2222
```

В Termux: `pkg install python`, скопировать файл и запускать `bridge` той же
командой. Флаги и env-переменные — те же, что у Go-версии, включая
`-session-key`/`SESSION_KEY`.

## Сборка из исходников

```powershell
# Windows-бинарники → bin\agent.exe, bin\bridge.exe, bin\tokentool.exe
go build -trimpath -ldflags "-s -w" -o bin\agent.exe ./cmd/agent
go build -trimpath -ldflags "-s -w" -o bin\bridge.exe ./cmd/bridge
go build -trimpath -ldflags "-s -w" -o bin\tokentool.exe ./cmd/tokentool
```

Полная сборка (Windows + Termux + PIE-фолбэк + упаковка архивов):

```powershell
.\build.ps1
```

Проверки:

```bash
go vet ./...
go test ./...
cd relay && npm ci && npm run typecheck
python -m py_compile python/ssh_bridge.py
```

Релей:

```bash
cd relay
npm install
npm run typecheck
npm run deploy
```

## Протокол

Реализация релея — `relay/src/tunnel.ts`.

- `WS /t/<tunnel_id>` — туннель; id: 8–64 символа `[A-Za-z0-9_-]`.
- Первый кадр — текстовый JSON hello:
  - агент: `{"v":1,"role":"agent","token":"<owner-token>","session":"<session-token>"}`
  - bridge: `{"v":1,"role":"client","session":"<session-token>"}`
  - legacy bridge: `{"v":1,"role":"client","token":"<owner-token>"}`
- `owner-token` = `HMAC-SHA256(owner secret, tunnel_id)` в hex.
  `session-token` = `HMAC-SHA256(session key, "session:" + tunnel_id)` в hex.
- Релей хранит owner-секрет (Worker secret), а для сессии — только
  `SHA-256(session-token)` в Durable Object storage.
- Ответ: `{"v":1,"ok":true}` либо `{"v":1,"ok":false,"error":"..."}`.
- Когда оба конца авторизованы, обоим уходит `{"v":1,"event":"paired"}`.
- Повторное подключение той же роли вытесняет старый сокет (код `4410`) —
  одна активная пара на туннель.
- `{"v":1,"event":"peer_closed"}` — пир отключился;
  `{"v":1,"ping":true}` → `{"v":1,"pong":true}` (heartbeat агента продлевает TTL).
- Дальше по соединению — yamux: keepalive 15s, таймаут открытия потока 10s.

| Код закрытия | Значение |
|---|---|
| `1011` | релей не настроен (нет `AUTH_TOKEN`) |
| `4400` | ошибка протокола / hello timeout |
| `4401` | неверный owner/session токен |
| `4402` | нет пары, агент офлайн или сессия истекла |
| `4403` | пир потерян |
| `4410` | соединение вытеснено новым |

## Безопасность

- Релей не видит открытый трафик: SSH шифрует данные end-to-end.
- Owner-секрет (`AUTH_TOKEN`) живёт только в секрете Cloudflare и на домашнем ПК
  (у агента). bridge его не получает.
- В новом режиме bridge получает только временный session key. Релей хранит его
  хеш и удаляет при отключении агента или истечении TTL (90 секунд без heartbeat).
- Отдельный owner-токен на каждый `tunnel_id` — компрометация одного токена не
  даёт доступ к остальным туннелям.
- Без `AUTH_TOKEN` релей не принимает подключения: `/health` → `503`,
  hello → `1011`.
- Транспорт до Cloudflare — TLS (`wss://`).
- Рекомендуется вход по SSH-ключам (`PasswordAuthentication no`) и запуск
  `bridge` на `127.0.0.1`, а не на `0.0.0.0`.
- Лимиты Cloudflare Free: 100k запросов/день, CPU 10 мс/запрос, WS-соединение
  не ограничено по времени, но при обновлении рантайма CF даёт ~20 минут на
  дренаж — поэтому переподключение обязательно (оно встроено).

## Структура репозитория

```text
.
├── relay/                  # Cloudflare Worker + Durable Object (TypeScript)
│   ├── src/index.ts        # HTTP + WS upgrade, /t/<tunnel_id>, /health
│   ├── src/tunnel.ts       # пары, session key, takeover, лимиты, alarm
│   └── src/auth.ts         # HMAC-SHA256, SHA-256, constant-time
├── cmd/
│   ├── agent/              # домашний ПК: WS + yamux server → sshd
│   ├── bridge/             # машина подключения: TCP listener + yamux client
│   └── tokentool/          # owner-токен из owner-секрета
├── internal/               # protocol, relayclient, sessionkey, wstransport, reconnect
├── python/ssh_bridge.py    # независимый клиент (stdlib-only)
├── termux/                 # install.sh / start.sh / README.txt
├── .github/workflows/      # CI: Go, TypeScript, Python
└── build.ps1               # кросс-сборка Windows + Android + архивы
```

## Лицензия

[MIT](LICENSE) © 2026 ssh-bridge contributors
