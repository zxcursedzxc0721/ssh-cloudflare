# ssh-bridge — аналог SSH через мост для ПК без белого IP

Позволяет подключиться по SSH к компьютеру, у которого **нет белого IP**
(за NAT/мобильным оператором). Вместо прямого TCP используется мост на
Cloudflare: оба конца сами устанавливают исходящее WebSocket-соединение,
релей склеивает их по `tunnel_id`. Несколько параллельных SSH-сессий
(ssh + scp одновременно) идут через одно WS-соединение (yamux).

```
[ssh -p 2222] ──► [bridge] ═wss═► [Cloudflare Worker → Durable Object "Tunnel"] ═wss═► [agent] ──► 127.0.0.1:22 (sshd)
   ваша машина                         (видит только шифротекст SSH)                домашний ПК
        └────────────── один WS с yamux: N параллельных SSH-потоков ──────────────┘
```

## Компоненты

| Каталог | Что это | Язык |
|---|---|---|
| `relay/` | Релей на Cloudflare Workers + Durable Object: принимает WebSocket обоих концов и склеивает их в пару | TypeScript |
| `cmd/agent` | На домашнем ПК. Постоянное WS + yamux-сервер; каждый поток — дозвон до локального sshd | Go |
| `cmd/bridge` | На вашей машине. Слушает `127.0.0.1:2222`, постоянное WS + yamux-клиент; каждое TCP-подключение = yamux-поток | Go |
| `cmd/tokentool` | Выводит токен туннеля из мастер-токена (HMAC-SHA256) | Go |
| `internal/protocol` | Кадры протокола: JSON-служебные + бинарные = данные SSH | Go |
| `internal/relayclient` | WS-клиент релея: handshake, DeriveToken/ResolveToken | Go |
| `internal/wstransport` | Адаптер WS → io.ReadWriteCloser для yamux | Go |
| `internal/reconnect` | Backoff с джиттером (1s→30s, ±50%) | Go |
| `python/ssh_bridge.py` | **Клиент одной строкой**: `agent`/`bridge`/`token` — полная замена Go-бинарников, только stdlib (WS + yamux написаны с нуля) | Python |

## Протокол (согласован с `relay/src/tunnel.ts`)

- `WS /t/<tunnel_id>` — туннель (id: 8–64 символа `[A-Za-z0-9_-]`).
- Первый кадр — текстовый JSON hello: `{"v":1,"role":"agent"|"client","token":"..."}`.
- **Фаза 2:** `token` = `HMAC-SHA256(мастер-токен, tunnel_id)` в hex; релей
  хранит только мастер (Worker secret) и выводит ожидаемый токен на лету.
  Утечка токена одного туннеля не открывает остальные.
- Ответ: `{"v":1,"ok":true}` либо `{"v":1,"ok":false,"error":"bad token"...}`.
- Когда оба конца авторизованы — обоим уходит `{"v":1,"event":"paired"}`.
- **Takeover (фазы 3–4):** повторное подключение того же role вытесняет
  старый сокет (код закрытия `4410`); `busy` больше нет — одна активная пара.
- `{"v":1,"event":"peer_closed"}` — пир отключился; `{"v":1,"ping":true}` → `{"v":1,"pong":true}`.
- Коды закрытия: `4400` протокол, `4401` токен, `4402` нет пары, `4403` пир потерян, `4410` вытеснен.
- Дальше по соединению идёт **yamux**: keepalive 15s, таймаут открытия потока 10s.

## Запуск

### 1. Релей (уже задеплоен)

```powershell
cd relay
npx wrangler login                                # однократно
npx wrangler deploy                               # → https://ssh-bridge-relay.<аккаунт>.workers.dev
$master | npx wrangler secret put AUTH_TOKEN      # мастер-токен (см. relay/.dev.vars)
```

### 2. Токен туннеля

```powershell
# либо вывести готовый токен:
bin\tokentool.exe -master <AUTH_TOKEN> -tunnel myhome01
# либо сразу передать мастер агенту/bridge флагом -master (он сами выведут HMAC)
```

### 3. Агент — на домашнем ПК (без белого IP)

```powershell
bin\agent.exe -relay https://ssh-bridge-relay.<аккаунт>.workers.dev `
              -tunnel myhome01 -master <AUTH_TOKEN> -target 127.0.0.1:22
```

### 4. Bridge — на вашей машине + подключение

```powershell
bin\bridge.exe -relay https://ssh-bridge-relay.<аккаунт>.workers.dev `
               -tunnel myhome01 -master <AUTH_TOKEN> -listen 127.0.0.1:2222
```

```powershell
ssh -p 2222 <юзер>@127.0.0.1        # параллельно можно второй ssh/scp — yamux
```

Переподключения автоматические (backoff+джиттер): при обрыве WS агент или
bridge переподключается, новое подключение вытесняет зомби-сокет, слушатель
bridge остаётся открытым.

### 5. Телефон (Termux) — подключение с телефона

Бинарники для Android собираются кросс-компиляцией (CGO off, статический
ELF — совместим с bionic в Termux):

```powershell
.\build.ps1
# → dist/ssh-bridge-termux-arm64.tar.gz   (большинство телефонов)
# → dist/ssh-bridge-termux-arm.tar.gz     (старые armv7)
```

Перенеси tar.gz на телефон (USB, облако, `adb push` — как удобно), дальше
в Termux:

```sh
pkg install openssh
cd ~/storage/download                     # или куда положил архив
tar -xzf ssh-bridge-termux-arm64.tar.gz
cd ssh-bridge-termux-arm64
sh install.sh                             # кладёт в ~/ssh-bridge, пишет config.env
nano ~/ssh-bridge/config.env              # TUNNEL_ID + SSH_BRIDGE_MASTER
sh ~/ssh-bridge/start.sh                  # поднять мост (в отдельной сессии Termux)
ssh -p 2222 <юзер>@127.0.0.1              # ssh с телефона на домашний ПК
```

sshd на ПК с `PasswordAuthentication no` — сгенерируй ключ на телефоне
(`ssh-keygen -t ed25519`) и добавь `id_ed25519.pub` в `authorized_keys` на ПК.
Чтобы Android не усыплял Termux: `termux-wake-lock` + исключить Termux из
оптимизации батареи. Пакет также содержит `agent` — им можно открыть доступ
к самому телефону (Termux `sshd` слушает `8022`), см. `termux/README.txt`.

### 6. Python-клиент — альтернатива Go-бинарникам

`python/ssh_bridge.py` — один файл на стандартной библиотеке (pip не нужен),
те же команды и флаги, что у Go. Бинарно совместим с Go-клиентами: можно
смешивать (Go-агент ↔ Python-мост и наоборот — проверено).

```powershell
python python\ssh_bridge.py token -master <AUTH_TOKEN> -tunnel myhome01   # как tokentool
python python\ssh_bridge.py agent  -relay <URL> -tunnel myhome01 -master <AUTH_TOKEN> -target 127.0.0.1:22
python python\ssh_bridge.py bridge -relay <URL> -tunnel myhome01 -master <AUTH_TOKEN> -listen 127.0.0.1:2222
```

В Termux вместо Go-пакета: `pkg install python`, скопировать файл на телефон
и запускать `bridge` той же командой. Env-переменные те же:
`RELAY_URL`, `TUNNEL_ID`, `RELAY_TOKEN`, `SSH_BRIDGE_MASTER`, `SSHD_TARGET`.

## Тесты

```powershell
# юнит-интеграционный тест релея (локальный: cd relay; npx wrangler dev)
node relay\test\relay-test.mjs

# сквозной тест туннеля: reuse, ДВЕ ПАРАЛЛЕЛЬНЫЕ сессии (yamux), 100 КБ
node test\e2e-tunnel.mjs

# против прода
$env:RELAY_URL = "https://ssh-bridge-relay.<аккаунт>.workers.dev"
node relay\test\relay-test.mjs
node test\e2e-tunnel.mjs
```

## Статус и дорожная карта

- [x] Фаза 0–1: релей + agent + bridge, живой ssh через локальный и боевой релей
- [x] Фаза 2: HMAC-токены на каждый туннель (мастер — Worker secret)
- [x] Фаза 3: yamux — параллельные ssh/scp через одно WS (проверено e2e)
- [x] Фаза 4: reconnect с backoff+джиттером, takeover вместо busy, keepalive 15s
      (проверено: убийство агента на ходу → ssh восстанавливается)
- [x] Python-клиент `python/ssh_bridge.py` (stdlib-only, свой WS + свой yamux):
      токен = Go байт-в-байт, все комбинации Go↔Python, мультиплекс,
      переподключение, takeover, scp 2 МБ, relay-test 11/11, e2e 4/4
- [ ] Фаза 5: установщик, сервисы — по решению владельца, пропущена
- [ ] Фаза 6: метрики/наблюдаемость
