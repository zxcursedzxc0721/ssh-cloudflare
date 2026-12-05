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
- [Конфигурация](#конфигурация)
- [Android / Termux](#android--termux)
- [Python-клиент](#python-клиент)
- [Сборка из исходников](#сборка-из-исходников)
- [Протокол](#протокол)
- [Безопасность](#безопасность)
- [Тестирование](#тестирование)
- [Структура репозитория](#структура-репозитория)
- [Документация](#документация)
- [Лицензия](#лицензия)

## Возможности

- **Работает за NAT и мобильным оператором** — оба клиента подключаются к релею
  исходящим `wss://`, входящие порты не нужны.
- **Настоящий SSH** — трафик идёт end-to-end между `ssh` и `sshd`; релей видит
  только шифротекст SSH.
- **Мультиплексирование** — несколько параллельных `ssh`/`scp` сессий идут через
  одно WebSocket-соединение благодаря [yamux](https://github.com/hashicorp/yamux).
- **Автовосстановление** — экспоненциальный backoff с джиттером (1s → 30s),
  повторное подключение вытесняет «зомби»-сокет на релее.
- **Токены на HMAC** — отдельный токен на каждый туннель, утечка одного не
  открывает остальные.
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

    B->>R: WSS /t/<tunnel_id> + hello(role=client, token)
    A->>R: WSS /t/<tunnel_id> + hello(role=agent, token)
    R-->>B: paired
    R-->>A: paired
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
| `cmd/tokentool` | Выводит токен туннеля из мастер-токена (HMAC-SHA256) | Go |
| `internal/protocol` | Кадры протокола: JSON-служебные + бинарные = данные SSH | Go |
| `internal/relayclient` | WS-клиент релея: handshake, `DeriveToken`/`ResolveToken` | Go |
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

Задайте мастер-токен (секрет Cloudflare; в репозиторий он не попадает):

```powershell
# сгенерировать случайный мастер-токен, например:
$master = -join ((1..64) | ForEach-Object { [char](Get-Random -InputObject "0123456789abcdef".ToCharArray()) })
$master | npx wrangler secret put AUTH_TOKEN
```

Локальная разработка: `npx wrangler dev` (порт `8787`), мастер-токен — в
`relay/.dev.vars` (`AUTH_TOKEN=...`).

### 2. Выбрать `tunnel_id`

`tunnel_id` — это «номер комнаты», он обязан совпадать у `agent` и `bridge`.
Допустимы `[A-Za-z0-9_-]`, **минимум 8 символов** (`myhome01`, `office-pc`).

Токен туннеля выводится из мастера автоматически, если передать `-master`.
Если нужно раздать готовый токен, не раскрывая мастер:

```powershell
bin\tokentool.exe -master <AUTH_TOKEN> -tunnel myhome01
```

### 3. Запустить агент — на домашнем ПК

```powershell
bin\agent.exe -relay https://ssh-bridge-relay.<account>.workers.dev `
              -tunnel myhome01 -master <AUTH_TOKEN> -target 127.0.0.1:22
```

Ожидаемый лог: `agent: подключён tunnel=myhome01, жду потоки`.

### 4. Запустить bridge — на машине подключения

```powershell
bin\bridge.exe -relay https://ssh-bridge-relay.<account>.workers.dev `
               -tunnel myhome01 -master <AUTH_TOKEN> -listen 127.0.0.1:2222
```

### 5. Подключиться

```powershell
ssh -p 2222 <user>@127.0.0.1
```

Можно открывать сколько угодно `ssh`/`scp` одновременно — они пойдут через
один WebSocket. Переподключения автоматические: слушатель `bridge` не закрывается.

> **Пароли?** Рекомендуется вход по ключам. На Windows-ПК пользователь из группы
> «Администраторы» читает ключи из `C:\ProgramData\ssh\administrators_authorized_keys`,
> а не из `~/.ssh/authorized_keys`.

## Конфигурация

Все флаги имеют env-аналоги (удобно для служб и Termux).

| Флаг | Env | По умолчанию | Команда |
|---|---|---|---|
| `-relay` | `RELAY_URL` | `http://127.0.0.1:8787` | `agent`, `bridge` |
| `-tunnel` | `TUNNEL_ID` | — | `agent`, `bridge` |
| `-token` | `RELAY_TOKEN` | — | `agent`, `bridge` |
| `-master` | `SSH_BRIDGE_MASTER` | — | `agent`, `bridge` |
| `-target` | `SSHD_TARGET` | `127.0.0.1:22` | `agent` |
| `-listen` | — | `127.0.0.1:2222` | `bridge` |
| `-wait` | — | `15s` | `bridge` |

- Укажите **либо** `-token`, **либо** `-master` (из мастера токен выводится на месте).
- `-relay` принимает и `http(s)://`, и `ws(s)://`.
- `-wait` — сколько ждать готовности туннеля на одно входящее TCP-подключение.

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
nano ~/ssh-bridge/config.env  # TUNNEL_ID + SSH_BRIDGE_MASTER
sh ~/ssh-bridge/start.sh      # поднять мост в отдельной сессии Termux
ssh -p 2222 <user>@127.0.0.1  # ssh с телефона на домашний ПК
```

- Пакет содержит и `agent` — им можно открыть доступ к самому телефону
  (`termux/sshd` слушает `8022`), см. `termux/README.txt`.
- Чтобы Android не усыплял Termux: `termux-wake-lock` и «Батарея → Termux →
  Без ограничений».
- Если статический бинарник не запускается, в пакете есть PIE-фолбэк:
  `bridge-pie` / `agent-pie` (только arm64).

Пошаговая инструкция для телефона — в [PHONE.md](PHONE.md).

## Python-клиент

`python/ssh_bridge.py` — один файл, только стандартная библиотека (pip не нужен):
WebSocket (RFC 6455) и yamux реализованы с нуля и бинарно совместимы с Go-версией.
Можно смешивать стороны: Go-агент ↔ Python-мост и наоборот.

```powershell
python python\ssh_bridge.py token  -master <AUTH_TOKEN> -tunnel myhome01
python python\ssh_bridge.py agent  -relay <URL> -tunnel myhome01 -master <AUTH_TOKEN> -target 127.0.0.1:22
python python\ssh_bridge.py bridge -relay <URL> -tunnel myhome01 -master <AUTH_TOKEN> -listen 127.0.0.1:2222
```

В Termux: `pkg install python`, скопировать файл и запускать `bridge` той же
командой. Флаги и env-переменные — те же, что у Go-версии.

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
  `{"v":1,"role":"agent"|"client","token":"..."}`.
- `token` = `HMAC-SHA256(мастер-токен, tunnel_id)` в hex. Релей хранит только
  мастер (Worker secret) и считает ожидаемый токен на лету.
- Ответ: `{"v":1,"ok":true}` либо `{"v":1,"ok":false,"error":"bad token"}`.
- Когда оба конца авторизованы, обоим уходит `{"v":1,"event":"paired"}`.
- Повторное подключение той же роли вытесняет старый сокет (код `4410`) —
  одна активная пара на туннель.
- `{"v":1,"event":"peer_closed"}` — пир отключился;
  `{"v":1,"ping":true}` → `{"v":1,"pong":true}`.
- Дальше по соединению — yamux: keepalive 15s, таймаут открытия потока 10s.

| Код закрытия | Значение |
|---|---|
| `4400` | ошибка протокола |
| `4401` | неверный токен |
| `4402` | нет пары / таймаут ожидания |
| `4403` | пир потерян |
| `4410` | соединение вытеснено новым |

## Безопасность

- Релей не видит открытый трафик: SSH шифрует данные end-to-end.
- Мастер-токен живёт только в `relay/.dev.vars`, в секрете Cloudflare и на ваших
  машинах. В репозиторий он не попадает.
- Отдельный токен на каждый `tunnel_id` — компрометация одного токена не даёт
  доступ к остальным туннелям.
- Транспорт до Cloudflare — TLS (`wss://`).
- Рекомендуется вход по SSH-ключам (`PasswordAuthentication no`) и запуск
  `bridge` на `127.0.0.1`, а не на `0.0.0.0`.
- Лимиты Cloudflare Free: 100k запросов/день, CPU 10 мс/запрос, WS-соединение
  не ограничено по времени, но при обновлении рантайма CF даёт ~20 минут на
  дренаж — поэтому переподключение обязательно (оно встроено).

## Тестирование

```bash
cd relay
npm test                 # 11 проверок протокола против локального релея
RELAY_URL=https://ssh-bridge-relay.<account>.workers.dev npm test   # против прода
```

Тест проверяет health, закрытие без hello, неверный токен, HMAC-handshake,
paired, пересылку данных в обе стороны, ping/pong, takeover обоих концов и
переиспользование туннеля.

Проверено на практике: параллельные SSH-сессии, `scp` (2 МБ, SHA-256 совпал),
перезапуск агента посреди сессии, вход по паролю и по ключу, все комбинации
Go ↔ Python клиентов.

## Структура репозитория

```text
.
├── relay/                  # Cloudflare Worker + Durable Object (TypeScript)
│   ├── src/index.ts        # HTTP + WS upgrade, /t/<tunnel_id>
│   ├── src/tunnel.ts       # логика пар и takeover
│   ├── src/auth.ts         # HMAC-SHA256, constant-time
│   └── test/relay-test.mjs # 11 проверок протокола
├── cmd/
│   ├── agent/              # домашний ПК: WS + yamux server → sshd
│   ├── bridge/             # машина подключения: TCP listener + yamux client
│   └── tokentool/          # токен туннеля из мастер-токена
├── internal/               # protocol, relayclient, wstransport, reconnect
├── python/ssh_bridge.py    # независимый клиент (stdlib-only)
├── termux/                 # install.sh / start.sh / README.txt
├── build.ps1               # кросс-сборка Windows + Android + архивы
├── PHONE.md                # инструкция для телефона
└── HANDOFF.md              # технические заметки по проекту
```

## Документация

- [PHONE.md](PHONE.md) — пошаговое подключение с телефона через Termux.
- [HANDOFF.md](HANDOFF.md) — детали реализации, известные ловушки и заметки.

## Лицензия

[MIT](LICENSE) © 2026 ssh-bridge contributors
