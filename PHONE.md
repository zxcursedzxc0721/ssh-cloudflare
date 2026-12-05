# ИНСТРУКЦИЯ: подключение к ПК с телефона по SSH

Мост: телефон → Cloudflare Worker → домашний ПК (у ПК нет белого IP).
На телефоне ставится **bridge**, на ПК уже работает **agent**.

> **`<AUTH_TOKEN>`** — подставь свой мастер-токен. Он НЕ хранится в репозитории:
> лежит в `relay/.dev.vars` на ПК и в секрете Cloudflare `AUTH_TOKEN`.
> В примерах он встречается несколько раз — замени все вхождения.

---

## ШАГ 1. Установить Termux

Скачать **с F-Droid** (не с Play Store — там устаревшая версия):

```
https://f-droid.org/packages/com.termux/
```

Открыть APK и установить. Разрешить установку из неизвестных источников, если спросит.

---

## ШАГ 2. Узнать архитектуру телефона

Открыть Termux и выполнить:

```sh
uname -m
```

| Вывод | Какой пакет брать |
|---|---|
| `aarch64` или `arm64` | **ssh-bridge-termux-arm64** |
| `armv7l`, `armv8l`, `arm` | **ssh-bridge-termux-arm** |

Современные телефоны почти всегда `aarch64`.

---

## ШАГ 3. Перекинуть пакет на телефон

Файлы лежат на компьютере в `F:\ssh\dist\`:

| Файл | Размер |
|---|---|
| `ssh-bridge-termux-arm64.tar.gz` | 10.8 MB |
| `ssh-bridge-termux-arm.tar.gz` | 6.4 MB |

Передать на телефон любым способом:

- **Telegram**: «Сохранённые сообщения» → отправить файл → на телефоне «Сохранить в загрузки»
- **USB**: скопировать в `Загрузки` телефона
- **Облако**: Google Drive / Яндекс.Диск → скачать на телефон

В итоге файл должен лежать в `Загрузки` телефона.

---

## ШАГ 4. Распаковать в Termux

```sh
cd ~
tar -xzf /sdcard/Download/ssh-bridge-termux-arm64.tar.gz
```

Если `tar` не найден: `pkg install tar`
Ели брал пакет arm — подставить `ssh-bridge-termux-arm.tar.gz`.

Проверить:

```sh
ls -la ~/ssh-bridge-termux-arm64/
```

Должны быть: `agent`, `agent-pie`, `bridge`, `bridge-pie`, `install.sh`, `start.sh`, `tokentool`, `README.txt`

---

## ШАГ 5. Установить

```sh
cd ~/ssh-bridge-termux-arm64
sh install.sh
```

Ожидаемый вывод:
```
Установлено в /data/data/com.termux/files/home/ssh-bridge
```

---

## ШАГ 6. Запустить bridge (НАПРЯМУЮ, без config.env)

Это **самый надёжный способ** — обходит все скрипты и сразу видно, что происходит.

Если телефон `aarch64`:
```sh
~/ssh-bridge/bridge-pie -relay https://ssh-bridge-relay.daniilkarabutov465.workers.dev -tunnel myhomemain -master <AUTH_TOKEN>
```

Если телефон `arm` (нет PIE-фолбэка, использовать статический):
```sh
~/ssh-bridge/bridge -relay https://ssh-bridge-relay.daniilkarabutov465.workers.dev -tunnel myhomemain -master <AUTH_TOKEN>
```

### Что ожидать

Успех:
```
bridge: слушаю 127.0.0.1:2222 → relay=https://ssh-bridge-relay.daniilkarabutov465.workers.dev tunnel=myhomemain
```
Скрипт завис в ожидании — это нормально, он ждёт агента. **Не закрывать.**

### Если ошибка

| Сообщение | Что делать |
|---|---|
| `Permission denied` | `chmod +x ~/ssh-bridge/*` и повторить |
| `нужен -tunnel (или TUNNEL_ID)` **при явно указанном `-tunnel`** | бинарник не тот → перекинуть пакет заново (шаг 3-4) |
| `no such file or directory` | не выполнен шаг 5 → `sh install.sh` |
| `linker64 not found` / не запускается статический | использовать `bridge-pie`, а не `bridge` |
| `4401` / `неверный токен` | неверный `-master` → скопировать заново |

**Оставь bridge запущенным в Termux. Не сворачивай и не закрывай окно.**

---

## ШАГ 7. Проверить SSH-ключ на телефоне

Парольный вход в SSH **выключен** — нужен ключ.

```sh
ls -la ~/.ssh/
```

Если там есть `id_ed25519` (приватный) — ключ уже есть, переходи к шагу 8.

Если пусто — сгенерировать:
```sh
pkg install openssh
ssh-keygen -t ed25519 -N "" -f ~/.ssh/id_ed25519
cat ~/.ssh/id_ed25519.pub
```

Вывод `cat` нужно отправить на компьютер и добавить в
`C:\ProgramData\ssh\administrators_authorized_keys` (на ПК уже есть ключ `u0_a412@localhost` — если он принадлежит этому телефону, ничего добавлять не надо).

---

## ШАГ 8. На компьютере запустить agent

Отдельное окно PowerShell:

```powershell
F:\ssh\bin\agent.exe -relay https://ssh-bridge-relay.daniilkarabutov465.workers.dev -tunnel myhomemain -master <AUTH_TOKEN> -target 127.0.0.1:22
```

Ожидаемый вывод:
```
agent: подключён tunnel=myhomemain, жду потоки
```

**`tunnel` и `master` обязаны совпадать на телефоне и на ПК.**

---

## ШАГ 9. Подключиться с телефона

В **новом** окне Termux (bridge оставить работать):

```sh
ssh -p 2222 <юзер>@127.0.0.1
```

Попросит пароль? → ключ не подхватился, вернись к шагу 7.

Успех: ты внутри командной строки Windows-ПК.

---

## Если bridge умер

Android усыпляет Termux. Перед подключением:

```sh
termux-wake-lock
```

И в настройках Android: **Батарея → Termux → «Без ограничений»** (отключить оптимизацию).

Перезапуск после сбоя:
```sh
~/ssh-bridge/bridge-pie -relay https://ssh-bridge-relay.daniilkarabutov465.workers.dev -tunnel myhomemain -master <AUTH_TOKEN>
```

---

## Быстрая шпаргалка (всё в одну строку)

Телефон:
```sh
~/ssh-bridge/bridge-pie -relay https://ssh-bridge-relay.daniilkarabutov465.workers.dev -tunnel myhomemain -master <AUTH_TOKEN>
```

ПК (отдельное окно):
```powershell
F:\ssh\bin\agent.exe -relay https://ssh-bridge-relay.daniilkarabutov465.workers.dev -tunnel myhomemain -master <AUTH_TOKEN> -target 127.0.0.1:22
```

Телефон (подключение):
```sh
ssh -p 2222 <юзер>@127.0.0.1
```

---

## АЛЬТЕРНАТИВА: Python-клиент (один файл, без Go)

Если Go-бинарник не подходит — `python/ssh_bridge.py` из репо: один файл, только стандартная
библиотека (pip не нужен). Копируешь файл на телефон и запускаешь **такими же флагами**:

```sh
# В Termux: pkg install python
python ssh_bridge.py bridge -relay https://ssh-bridge-relay.daniilkarabutov465.workers.dev -tunnel myhomemain -master <AUTH_TOKEN>
```

На ПК то же самое с `agent` вместо `bridge` (или Go-бинарник — они совместимы, проверено:
Py-мост↔Go-агент, Py-агент↔Go-мост, Py↔Py). Подключение с телефона не меняется:
`ssh -p 2222 <юзер>@127.0.0.1`.

Прочие команды: `python ssh_bridge.py token -master <токен> -tunnel <id>` (печатает токен,
как tokentool), `--version`. Все флаги те же, что у Go: `-relay/-tunnel/-token/-master`,
у agent ещё `-target`, у bridge `-listen/-wait`.
