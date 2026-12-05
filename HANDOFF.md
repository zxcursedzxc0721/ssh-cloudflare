# ПЕРЕДАЧА ПРОЕКТА ssh-bridge — всё, что известно

## 0. ЦЕЛЬ (дословно от пользователя)
> «я хочу создать аналог ssh но сделать его таким чтоб люди которые например хотят подключиться к пк (у пк нету белого айпи...) и по этому по обычному ssh не возможно подключиться и я хочу использовать какой мост между этими двумя чтоб можно было подключиться и я предлагаю на этот мост поставить например Cloudflare воркер»

Подтверждённые решения: строить СВОЙ мост с нуля (учебный/продукт), ТОЛЬКО SSH (не универсальный TCP), клиентская часть — **Go**, релей — **Cloudflare Worker + Durable Objects** (пользователь отказался от Oracle Cloud: «там в регистрации нужен телефон а российские номеры он не принимает»), релей на **TypeScript**, всё остальное — Go.

**Фазу 5 (UX/install) пользователь отменил:** «делай всё фазы кроме 5 не надо её». Фаза 6 (метрики) — опционально, не сделана.

---

## 1. ОКРУЖЕНИЕ (Windows!)
- Рабочая папка **`F:\ssh`** — git-репозиторий.
- **PowerShell 5.1** — НЕТ `-SkipHttpErrorCheck`, многое ломается. Использовать `curl.exe` (встроенный), не `Invoke-WebRequest`.
- **git bash лежит в `C:\Program Files\Git\bin\bash.exe` — команды `bash` в PATH НЕТ.** Для shell-скриптов вызывать его полным путём.
- `tar` есть. `ssh` = OpenSSH_for_Windows_9.5p1.
- Node v24.21.0, npm 12.2.0, wrangler 4.171.0, Go 1.26.5 (windows/386), git 2.52.
- **npm блокировал postinstall** → однажды выполнено: `npm install-scripts approve esbuild workerd` (workerd.exe в `node_modules/@cloudflare/workerd-windows-64/bin/`).
- Пользователь: `<юзер>@KOMPUTER`, в группе Администраторы (в примерах ниже — `<юзер>`).
- PowerShell пишет ошибки UTF-8 как кракозябры — не пугаться, читать `$LASTEXITCODE`.

## 2. GIT (всё закоммичено, рабочее дерево чистое)
Полный список коммитов: `git log --oneline`. Автор всех коммитов —
`ssh-bridge <ssh-bridge@users.noreply.github.com>` (личные данные из истории
вычищены, remote: `origin` → `https://github.com/zxcursedzxc0721/ssh-cloudflare`, ветка `main`).
- `.gitignore` (корень): `bin/`, `dist/`, `*.log`, `__pycache__/`, `*.pyc`;
  `relay/.gitignore`: `node_modules/`, `.wrangler/`, `.dev.vars`, `dist/`
- `.gitattributes`: `*.sh text eol=lf`, `*.ps1 eol=crlf` (**CRLF сломал бы Termux**)
- git config локально (в этом репо): `user.name=ssh-bridge`, `user.email=ssh-bridge@users.noreply.github.com`

## 3. СТРУКТУРА
```
F:\ssh\
  relay/                    TS Worker (релей)
    src/index.ts            HTTP + WS upgrade, путь /t/<tunnel_id>
    src/tunnel.ts           Durable Object «Tunnel» — вся логика пар
    src/auth.ts             HMAC-SHA256 токенов (crypto.subtle), constant-time
    src/env.ts              типы Env
    wrangler.toml           DO-биндинг TUNNEL/класс Tunnel, new_sqlite_classes
    .dev.vars               AUTH_TOKEN=мастер (в git НЕ попадает)
    tsconfig.json           @cloudflare/workers-types
    test/relay-test.mjs     11 проверок (запускается и против локального, и против прода)
    package.json            scripts: dev/deploy/typecheck/test
  cmd/agent/main.go         агент на домашнем ПК: WS к релею + yamux.Server → sshd
  cmd/bridge/main.go        мост на машине подключения: TCP-слушатель + yamux.Client
  cmd/tokentool/main.go     печатает HMAC-токен по мастеру и tunnel id
  internal/protocol/        JSON-кадры + коды закрытия
  internal/relayclient/     Dial/Read/WriteJSON/WriteData/Close + DeriveToken/ResolveToken
  internal/wstransport/     WS → io.ReadWriteCloser для yamux + YamuxConfig
  internal/reconnect/       Delay: backoff 1s→30s ±50% джиттер (math/rand/v2)
  termux/                   install.sh, start.sh, README.txt (LF!)
  python/ssh_bridge.py      PYTHON-КЛИЕНТ (один файл, только stdlib) — agent/bridge/token
  test/e2e-tunnel.mjs       сквозной тест: эхо-sshd + agent + bridge + параллельные сессии
  build.ps1                 кросс-сборка под Windows/Android + упаковка tar.gz
  bin/                      бинарники (в git НЕ попадают)
  dist/                     ssh-bridge-termux-*.tar.gz (в git НЕ попадают)
  HANDOFF.md                этот файл
```

## 4. РЕЛЕЙ (Cloudflare) — УЖЕ ЗАДЕПЛОЕН
**URL: `https://ssh-bridge-relay.daniilkarabutov465.workers.dev`**
`GET /health` → 200 `ssh-bridge relay ok`

### Мастер-токен (секрет, в репозиторий НЕ попадает):
```
<AUTH_TOKEN>
```
Реальное значение: `relay/.dev.vars` (файл в git-игноре) и Worker secret `AUTH_TOKEN`
(`wrangler secret put AUTH_TOKEN`). Токен в примерах ниже подставляется свой.
Токен туннеля = `HMAC-SHA256(мастер, tunnel_id)` hex. Клиенты сами выводят его из мастера через `-master`, либо получают готовый через `tokentool` и передают через `-token`.

### Протокол (relay/src/tunnel.ts)
- WS-путь **`/t/<tunnel_id>`**, регэксп: `/^[A-Za-z0-9_-]{8,64}$/` — **МИНИМУМ 8 СИМВОЛОВ**, иначе 404 ДО проверки токена. (`myhome1`, `pwtest1` = 7 символов → 404. Рабочие: `myhomemain`, `pwtest01`.)
- index.ts пробрасывает id в DO заголовком `x-tunnel-id`; DO сохраняет в attachment сокета `{tid}` при upgrade (переживает hibernation).
- Первый текстовый кадр: `hello {v, role, token}` (role = `agent`|`client`) → ответ `{ok:true}` или `{ok:false, error}` → обоим `{event:"paired"}` → далее бинарные кадры = данные SSH → `{event:"peer_closed"}` → `{ping:true}`→`{pong:true}`.
- **TAKEOVER симметричный**: повторный hello того же role → старый сокет закрывается с 4410, новый получает пару. `busy` УДАЛЁН.
- **КРИТИЧЕСКИЙ ФИКС**: `onLeave()` в конце ВСЕГДА вызывает `evaluatePairing()` — иначе после kick новый клиент не склеивается (старый сокет закрывается асинхронно ПОСЛЕ hello нового). FIFO на одном сокете: peer_closed идёт до paired.
- **Коды закрытия**: 4400 протокол, 4401 токен, 4402 нет пары, 4403 пир потерян, 4409 (больше не шлётся), 4410 replaced.

### Лимиты Cloudflare Free (проверено по docs)
100k запросов/день, CPU 10 мс/запрос, память 128 МБ, 6 одновременных исходящих соединений (только фаза ожидания заголовков). Длительность WS не ограничена, но при обновлениях рантайма CF даёт ~20 мин на дренаж → обязателен реконнект. Durable Objects: hibernation API (`acceptWebSocket`) переживает выгрузку из памяти. workers.dev бесплатен.

## 5. GO-БИНАРНИКИ — флаги и поведение
Общие флаги: `-relay` (env `RELAY_URL`, default `http://127.0.0.1:8787`), `-tunnel` (env `TUNNEL_ID`), `-token` (env `RELAY_TOKEN`), `-master` (env `SSH_BRIDGE_MASTER`).
- `agent`: `-target` (env `SSHD_TARGET`, default `127.0.0.1:22`)
- `bridge`: `-listen` (default `127.0.0.1:2222`), `-wait` (default `15s`)
- `bridge` при пустом `-tunnel` → `log.Fatal("нужен -tunnel (или TUNNEL_ID)")` (exit 1).
- `tokentool`: `-master`, `-tunnel` → печатает hex-токен.
- `bridge -h` → exit **0** (проверено). `bridge` без аргументов → exit 1.
- Логи на русском.

**Модель bridge**: слушатель всегда открыт; `sessionManager` = цикл establish → hub.set(mux) → опрос `IsClosed()` 250мс → hub.set(nil). `establish` = Dial → ждать paired с таймаутом через `time.AfterFunc(wait)` (по истечении `c.Close(4402)`) → `yamux.Client`. Каждый входящий TCP = отдельный yamux-поток, `handleConn` опросом 100мс ждёт hub до deadline `now+wait`, затем `mux.Open()` + двойной `io.Copy`.
**Модель agent**: runOnce = Dial → wait paired (БЕЗ таймаута) → `yamux.Server` → goroutine `mux.Accept()` → на поток `net.DialTimeout(target,5s)` + двойной `io.Copy`; смерть сессии → return `served=true` → переподключение (после served backoff сбрасывается в attempt=0).
**yamux** = hashicorp/yamux v0.1.2: EnableKeepAlive, KeepAliveInterval=15s, ConnectionWriteTimeout=10s, StreamOpenTimeout=10s, LogOutput=io.Discard. `Session.Close()` закрывает транспорт → строгая модель «mux-сессия = пара WS».
**wstransport.Conn**: бинарные кадры → буфер с partial-copy; текст `peer_closed` → `ErrPeerClosed` (роняет yamux); `pong`/`ping` игнор; прочее → ошибка. `Write` → WriteData, `Close` → `c.Close(1000)`.

## 5.1 PYTHON-КЛИЕНТ — `python/ssh_bridge.py` (полная замена Go для телефона)
Один файл (~1000 строк, **только stdlib**, Python 3.8+, копируется на телефон как есть).
Python здесь **нет** в PATH как `py` — только `python` (3.14.3, `E:\Program Files\Python314`).

**Команды (флаги 1:1 с Go):**
```
python ssh_bridge.py agent  -relay <url> -tunnel <id> -master <токен> [-token <hex>] [-target 127.0.0.1:22]
python ssh_bridge.py bridge -relay <url> -tunnel <id> -master <токен> [-listen 127.0.0.1:2222] [-wait 15s]
python ssh_bridge.py token  -master <токен> -tunnel <id>        # печатает hex, = tokentool
```
Env: `RELAY_URL`, `TUNNEL_ID`, `RELAY_TOKEN`, `SSH_BRIDGE_MASTER`, `SSHD_TARGET`. Общие флаги доступны и как `-x`, и как `--x`. `--version` → 1.0.0. Лог в stderr в формате Go (`2026/12/05 11:07:44 bridge: ...`).

**Внутри (написано с нуля, сверено с Go-исходниками):**
- **WebSocket RFC6455** поверх TCP/TLS-сокета (свой handshake 101 + Sec-WebSocket-Accept, маскирование клиента, фрагментация, ping/pong/close).
- **Релей-клиент**: resolve_url (http→ws, +`/t/<tunnel>`), derive_token = HMAC-SHA256 (байт-в-байт = Go), handshake `hello→ok`, `wait_paired` (без таймаута у agent, `-wait` у bridge, по таймауту close 4402).
- **yamux с нуля** (кадр 12 байт big-endian, клиент нечётные id с 1 / сервер чётные с 2, окна 256 КБ, SYN/ACK/FIN/RST через WindowUpdate, ping/goaway, keepalive 15с, таймаут живости 45с) — бинарно совместим с hashicorp/yamux v0.1.2.
- backoff `_delay()` = зеркало `reconnect.Delay` (1s→30s, ±50% джиттер).
- Модели agent/bridge идентичны Go (см. §5): hub + session manager, accept_stream → дозвон к sshd, `-wait`-дедлайн на входящий TCP.

## 6. СБОРКА ПОД ТЕЛЕФОН (build.ps1)
**ГЛАВНАЯ ЛОВУШКА: `build.ps1` обязан быть ASCII-only** — кириллица в `.ps1` ломает парсинг PowerShell 5.1 (он читает файл в ANSI). В строках нельзя `$Path:` — только `${Path}:`.
Сборки:
- windows → `bin/{agent,bridge,tokentool}.exe` (их читают тесты)
- `GOOS=linux CGO=0` → `bin/termux-arm64/`, `bin/termux-arm/` (GOARM=7)
- `GOOS=android CGO=0 -buildmode=pie` → `bin/android-arm64/{agent,bridge}-pie` (**фолбэк, только arm64**)
- ldflags `-s -w`, проверка ELF: `e_machine=183` (AArch64) / `40` (ARM)
- упаковка `dist/ssh-bridge-termux-{arm64,arm}.tar.gz` = binaries + install.sh + start.sh + README.txt

Проверенные факты о бинарниках:
- linux-статик: `ET_EXEC`, `PT_INTERP=False`, без `.dynamic`, без libc → грузится ядром напрямую.
- android-PIE: `ET_DYN`, `PT_INTERP=/system/bin/linker64`, 8.9 MiB (против 5.7).
- **`GOOS=android -buildmode=pie` на armv7 = ОШИБКА** «android/arm requires external (cgo) linking, but cgo is not enabled» → фолбэк только для arm64.
- Рецепт «другой ИИ» `go build -buildmode=pie -o bridge-android .` = «no Go files» — пакет лежит в `./cmd/bridge`, не в корне.

## 7. ТЕРМУКС — установка и запуск
- `termux/install.sh`: проверка архитектуры через `od -An -t u1 -j 18 -N 2 bridge`, копирует `agent bridge tokentool start.sh` (+`agent-pie bridge-pie` если есть) в **`~/ssh-bridge`**, пишет шаблон `config.env` (только если файла нет).
- `termux/start.sh`: sourcing `~/ssh-bridge/config.env`, проверки непустоты `TUNNEL_ID`/`SSH_BRIDGE_MASTER`, **фолбэк**: пробует `"$dir/bridge" -h`, при неудаче → `bridge-pie`, затем `exec` с флагами.
- Sandbox-тесты в Git Bash прошли (install exit=0, фолбэк-сообщение выводится).

### ⚠️ ГЛАВНЫЙ НЕРЕШЁННЫЙ БЛОКЕР — телефон
Симптом (вывод пользователя):
```
bridge не запускается, пробую PIE-фолбэк
2026/12/04 21:26:46 нужен -tunnel (или TUNNEL_ID)
```
**Парадокс, который НЕ удалось объяснить**: в `start.sh` проверка `[ -n "$TUNNEL_ID" ]` (с `exit 1`) стоит ДО фолбэка. Если бы `TUNNEL_ID` был пуст, скрипт вывел бы «заполни TUNNEL_ID» и вышел, НЕ напечатав фолбэк-сообщение. Но пользователь видит И фолбэк, И ошибку Go про пустой туннель. Значит проверка прошла (непустой), а бинарник получил пустой.
**Рабочие гипотезы**: (а) установленный `~/ssh-bridge/start.sh` на телефоне — устаревший/испорченный (пользователь долго сидел в nano, не зная как выйти, и мог переписать не тот файл); (б) `config.env` не сохранился/с пустыми значениями, а установленный start.sh отличается от репозиторного; (в) запускался не тот скрипт.
**Диагностика, которую нужно провести в первую очередь** (обход скриптов вообще):
```sh
ls -la ~/ssh-bridge/
~/ssh-bridge/bridge-pie -relay https://ssh-bridge-relay.daniilkarabutov465.workers.dev -tunnel myhomemain -master <AUTH_TOKEN>
```
Ожидаемый успех: `bridge: слушаю 127.0.0.1:2222 → relay=https://... tunnel=myhomemain`.
- `Permission denied` → `chmod +x ~/ssh-bridge/*`
- Если и при ЯВНО переданном `-tunnel` выдаёт «нужен -tunnel» → бинарник на телефоне не тот (stale), пересобрать/перекинуть.
- `No such file` → `~/ssh-bridge` не создан, надо `sh install.sh` из распакованного пакета.
**Полный путь пакета на телефоне неизвестен** — `~/ssh/ssh-bridge-termux-arm64` не существует (пользователь видит в промпте `.../ssh/ssh-bridge-termux-arm64`, но это другой путь). Найти через `find ~ -name install.sh`.
**Отдельно важна версия `start.sh` в пакете**: пользователь может распаковывать СТАРЫЙ tarball. Всегда пересобирать `build.ps1` и отдавать свежий `dist/`.

## 8. SSH НА ДОМАШНЕМ ПК — настройка (ГОТОВО, менялось в системе, не в репо)
- **Парольный вход ВЫКЛЮЧЕН**: `PasswordAuthentication no` в `C:\ProgramData\ssh\sshd_config`, пароль пользователя снят (пустой). Пароли и хелперы `SSH_ASKPASS` в репозиторий не попадают.
- **ВАЖНО**: пользователь-администратор → OpenSSH читает ключи из **`C:\ProgramData\ssh\administrators_authorized_keys`** (НЕ из `~/.ssh/authorized_keys`). Там ключи: `<юзер>@KOMPUTER` (ПК) и `u0_a355@localhost` (телефон, Termux). `PubkeyAuthentication yes`. ACL файла: Administrators+SYSTEM, полный доступ — sshd отклоняет файл с чужими правами.
- Новый ключ телефона добавляется строкой в этот же файл (старый утерян при переустановке Termux — юзер изменился с `u0_a412` на `u0_a355`).

## 9. ТЕСТЫ — ВСЕ ЗЕЛЁНЫЕ (локально и в проде)
- `relay/test/relay-test.mjs` — 11 проверок: health, бинарник до hello→4400, плохой токен→4401, HMAC-hello, paired, форвард в обе стороны, ping/pong, takeover второго клиента, сессия после takeover, takeover агента, переиспользование. Токен: `createHmac("sha256",MASTER).update(TUNNEL).digest("hex")`, `TUNNEL="testtunnel1"`. Поддерживает `RELAY_URL` env.
- `test/e2e-tunnel.mjs` — эхо-сервер fake sshd на `127.0.0.1:2220`, bridge на 2223, спавн `bin/agent.exe`+`bin/bridge.exe`, `echoSessionWithRetry` (повторы вместо waitForPort — **щуп порта создавал ЛОЖНУЮ сессию и давал busy!**), `concurrentSessions` (ДВА параллельных TCP-клиента → доказательство yamux), 100КБ round-trip. `TUNNEL="egotunnel1"`.
- **Живой ssh**: ключ добавлен в authorized_keys; прямой ssh → `DIRECT-SSH-OK`; через туннель локально → `THROUGH-TUNNEL-OK`; в прод до фаз 2-4 → `PROD-THROUGH-TUNNEL-OK`; после фаз 2-4 локально → `YAMUX-SSH-OK-1`, рестарт агента → `YAMUX-SSH-OK-2-AFTER-AGENT-RESTART`; прод → `PROD-YAMUX-OK`; **пароль напрямую → `PASSWORD-LOGIN-OK`; пароль через туннель (tunnel=pwtest01, порт 2244) → `PASSWORD-THROUGH-TUNNEL-OK`; ключ через туннель → `KEY-THROUGH-TUNNEL-OK`**.
- ssh-флаги для тестов: `-o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=$env:TEMP\kh_test -p 2222 "$env:USERNAME@127.0.0.1"`.
- **Python-клиент (2026-12-05, все зелёные)**: токен = Go байт-в-байт; ssh в комбинациях Py-мост+Go-агент / Py-агент+Go-мост / Py+Py; 3 параллельных ssh через один yamux (мультиплекс); убийство агента mid-session → мост переподключился, новый ssh поднялся; второй агент на туннель → кик 4410 (у обоих зацикливание киков — как у Go, штатно), после убийства лишнего — стабильно; `relay-test.mjs` 11/11 против прода; `e2e-tunnel.mjs` (с `RELAY_URL=<прод>`, без него ходит на 127.0.0.1:8787) 4/4; scp 2 МБ вверх и вниз через Python-туннель — SHA256 совпал; негативные CLI (нет -tunnel/-token, плохой -listen/-wait) → exit 1/2.
- ⚠️ `Start-Job` в PowerShell 5.1 для ssh-тестов не работает (exit 1, пусто) — только `Start-Process` с `-RedirectStandardOutput`. Remote shell = cmd: `&` работает, `;` — не разделитель.

**Прод-прогоны:**
```
$env:RELAY_URL="https://ssh-bridge-relay.daniilkarabutov465.workers.dev"; node relay\test\relay-test.mjs
node test\e2e-tunnel.mjs
```
Локальный релей: `wrangler dev` (порт 8787).

## 10. КАК ЗАПУСКАЕТСЯ СИСТЕМА (полная схема)
```
ssh -p 2222 юзер@127.0.0.1  →  bridge (TCP-слушатель)  ═wss═  Worker → DO «Tunnel»  ═wss═  agent  →  127.0.0.1:22 (sshd)
```
Оба конца сами инициируют исходящий WS (нужен белый IP НИКОМУ). Релей склеивает по `tunnel_id`, видит только SSH-шифротекст.
1. Релей — УЖЕ задеплоен, ничего запускать не надо.
2. **ПК**: `F:\ssh\bin\agent.exe -relay https://ssh-bridge-relay.daniilkarabutov465.workers.dev -tunnel myhomemain -master <AUTH_TOKEN> -target 127.0.0.1:22`
3. **Машина подключения**: `bridge` (те же `-relay/-tunnel/-master`, плюс `-listen 127.0.0.1:2222`)
4. `ssh -p 2222 юзер@127.0.0.1`
`tunnel_id` = «номер комнаты», ОБЯЗАН совпадать у обоих и быть ≥8 символов.

`tokentool` нужен ТОЛЬКО чтобы раздать готовый `-token` другим людям, не выдавая мастер. В одиночной работе НЕ нужен.


## 12. ИЗВЕСТНЫЕ ПРОБЛЕМЫ И ГОТВЫЕ ФИКСЫ (не повторять заново)
- npm блокировал postinstall → `npm install-scripts approve esbuild workerd`.
- TS `noUncheckedIndexedAccess` в `Object.values(pair)` → нужна проверка nil.
- `waitForPort` в e2e создавал ложную сессию → busy → заменён на `echoSessionWithRetry`.
- Дубль `const common` в e2e после правки → убран.
- В тесте takeover не забирали повторный paired у агента → добавлен assert.
- Гонка kick/evaluate в relay → `evaluatePairing()` в конце `onLeave()`.
- ASCII-only для `build.ps1`; `${Path}:` вместо `$Path:`; LF для `*.sh`.
- **Доступ к релею**: `wrangler login` (OAuth) уже выполнен; деплой `cd relay && npx wrangler deploy`.

## 13. ЧЕГО НЕ ДЕЛАТЬ
- Не использовать Oracle Cloud (нет русских номеров для регистрации).
- Не пытаться сырой TCP через Worker (только HTTP/WS; Spectrum платный).
- ~~Не писать Python-клиент~~ — **ОТМЕНЕНО пользователем (2026-12-05): Python-клиент НАПИСАН** (`python/ssh_bridge.py`, stdlib-only, свой WS + свой yamux, тесты зелёные, см. §5.1). Причина прежней рекомендации («Go работает на телефоне») верна, но пользователь выбрал Python осознанно.
- Не читать/не менять `relay/.dev.vars` в публичных артефактах (там мастер-токен).
