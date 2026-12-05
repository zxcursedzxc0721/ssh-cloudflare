ssh-bridge в Termux (Android)
=============================

Схема: телефон (bridge + ssh-клиент) -> Cloudflare Worker -> agent на домашнем ПК
-> локальный sshd. Входящие порты и белый IP не нужны.

Установка
---------
1. Установите SSH-клиент:
       pkg install openssh
2. Распакуйте архив и запустите установщик:
       sh install.sh
3. Заполните конфиг:
       nano ~/ssh-bridge/config.env
   Нужны RELAY_URL, TUNNEL_ID и SESSION_KEY. SESSION_KEY печатает agent
   на домашнем ПК при запуске.
4. Запустите мост (держите Termux открытым):
       sh ~/ssh-bridge/start.sh
   Или в фоне:
       nohup sh ~/ssh-bridge/start.sh >/dev/null 2>&1 &
5. Подключитесь:
       ssh -p 2222 <user>@127.0.0.1

Ключ действует, пока agent запущен. Перезапустили agent — возьмите новый
SESSION_KEY из его вывода и обновите config.env.

Если agent запущен с -session-key off (legacy), вместо SESSION_KEY заполните
SSH_BRIDGE_MASTER.

SSH-ключи
---------
Рекомендуется вход по ключам, а не по паролю.
На телефоне:
       ssh-keygen -t ed25519
       cat ~/.ssh/id_ed25519.pub
Публичный ключ добавьте на домашний ПК:
  - обычный пользователь: C:\Users\<user>\.ssh\authorized_keys
  - администратор Windows: C:\ProgramData\ssh\administrators_authorized_keys

Энергосбережение
----------------
Чтобы Android не усыплял Termux:
       termux-wake-lock
и в настройках приложения Termux выберите «Батарея -> Без ограничений».
start.sh сам вызывает termux-wake-lock, если команда доступна.

Если bridge не запускается
--------------------------
start.sh сначала пробует обычный bridge (GOOS=linux), затем PIE-фолбэк
bridge-pie (GOOS=android, /system/bin/linker64). Сообщение «использую
PIE-фолбэк» — это нормально. PIE-фолбэк есть только в arm64-архиве.

Доступ к самому телефону
-------------------------
В архиве есть agent. Им можно открыть доступ к Termux-sshd (порт 8022):
       pkg install openssh && sshd
       ~/ssh-bridge/agent -relay "$RELAY_URL" -tunnel "$TUNNEL_ID" \
           -master <OWNER_SECRET> -target 127.0.0.1:8022
Затем с другой машины:
       ssh -p 2222 <user>@127.0.0.1
