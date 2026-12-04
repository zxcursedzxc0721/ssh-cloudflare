# ssh-bridge — аналог SSH через мост для ПК без белого IP

Позволяет подключиться по SSH к компьютеру, у которого **нет белого IP**
(за NAT/мобильным оператором). Вместо прямого TCP используется мост на
Cloudflare: оба конца сами устанавливают исходящее WebSocket-соединение,
релей склеивает их по `tunnel_id`.

```
[ssh -p 2222] ──► [bridge] ═wss═► [Cloudflare Worker → Durable Object "Tunnel"] ═wss═► [agent] ──► 127.0.0.1:22 (sshd)
   ваша машина                         (видит только шифротекст SSH)                домашний ПК
```

## Компоненты

| Каталог | Что это | Язык |
|---|---|---|
| `relay/` | Релей на Cloudflare Workers + Durable Object: принимает WebSocket обоих концов и склеивает их в пару | TypeScript |
| `cmd/agent` | Запускается на домашнем ПК. Постоянно держит WS к релей, по событию `paired` дозванивается до локального sshd и копирует байты | Go |
| `cmd/bridge` | Запускается на вашей машине. Слушает `127.0.0.1:2222`, на каждое подключение открывает WS к релей и копирует байты | Go |
| `internal/protocol` | Кадры протокола: JSON-служебные + бинарные = данные SSH | Go |
| `internal/relayclient` | WS-клиент релея: handshake (hello → ok), запись/чтение | Go |

## Протокол (согласован с `relay/src/tunnel.ts`)

- `WS /t/<tunnel_id>` — туннель (id: 8–64 символа `[A-Za-z0-9_-]`).
- Первый кадр — текстовый JSON hello: `{"v":1,"role":"agent"|"client","token":"..."}`.
- Ответ: `{"v":1,"ok":true}` либо `{"v":1,"ok":false,"error":"busy"|"bad token"...}`.
- Когда оба конца авторизованы — обоим уходит `{"v":1,"event":"paired"}`, после чего **бинарные кадры** форвардятся в противоположный конец.
- `{"v":1,"event":"peer_closed"}` — пир отключился; `{"v":1,"ping":true}` → `{"v":1,"pong":true}`.
- Коды закрытия: `4400` протокол, `4401` токен, `4402` нет пары, `4403` пир потерян, `4409` занят, `4410` вытеснен.

## Запуск

### 1. Релей (уже задеплоен)

```powershell
cd relay
npx wrangler login                                # однократно
npx wrangler deploy                               # → https://ssh-bridge-relay.<аккаунт>.workers.dev
$token | npx wrangler secret put AUTH_TOKEN       # секрет (см. relay/.dev.vars)
```

### 2. Агент — на домашнем ПК (без белого IP)

```powershell
bin\agent.exe -relay https://ssh-bridge-relay.<аккаунт>.workers.dev `
              -tunnel myhome1 `
              -token <AUTH_TOKEN> `
              -target 127.0.0.1:22
```

### 3. Bridge — на вашей машине + подключение

```powershell
bin\bridge.exe -relay https://ssh-bridge-relay.<аккаунт>.workers.dev `
               -tunnel myhome1 `
               -token <AUTH_TOKEN> `
               -listen 127.0.0.1:2222
```

```powershell
ssh -p 2222 <юзер>@127.0.0.1
```

`tunnel_id` и `token` — общие у agent и bridge; токен не хранится в URL,
передаётся только в первом кадре WS и проверяется в постоянное время.

## Тесты

```powershell
# юнит-интеграционный тест релея (нужен локальный wrangler dev: cd relay; npx wrangler dev)
node relay\test\relay-test.mjs

# сквозной тест туннеля (эхо-сервер вместо sshd): 3 сессии, 100 КБ
node test\e2e-tunnel.mjs

# против прода
$env:RELAY_URL = "https://ssh-bridge-relay.<аккаунт>.workers.dev"
node relay\test\relay-test.mjs
node test\e2e-tunnel.mjs
```

## Статус и дорожная карта

- [x] Фаза 0–1: релей + agent + bridge, живой ssh через локальный и боевой релей
- [x] Базовый AUTH: общий токен, busy, анти-hijack (второй agent вытесняет первый)
- [ ] Фаза 2: токены на каждый туннель (HMAC от мастер-токена)
- [ ] Фаза 3: yamux — несколько параллельных сессий через один WS
- [ ] Фаза 4: heartbeat/дренаж CF (~20 мин) с джиттером, автопереподключение
- [ ] Фаза 5: установщик, systemd/Windows-сервис, конфиг
