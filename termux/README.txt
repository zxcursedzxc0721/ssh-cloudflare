ssh-bridge для Termux (Android)
================================

Пакет даёт mост, чтобы подключаться по SSH с телефона к домашнему ПК
(у ПК нет белого IP). Телефон = bridge + ssh-клиент, на ПК работает agent.

Установка
---------
1. Установи SSH-клиент:
       pkg install openssh
2. Распакуй и установи (из каталога пакета):
       sh install.sh
3. Заполни конфиг:
       nano ~/ssh-bridge/config.env      # TUNNEL_ID и SSH_BRIDGE_MASTER
4. Подними мост (лучше в отдельной сессии Termux):
       sh ~/ssh-bridge/start.sh
   либо в фоне:
       nohup sh ~/ssh-bridge/start.sh >/dev/null 2>&1 &
5. Подключайся:
       ssh -p 2222 юзер@127.0.0.1

Ключи
-----
sshd на ПК обычно с PasswordAuthentication no - добавь ключ телефона:
       ssh-keygen -t ed25519
       cat ~/.ssh/id_ed25519.pub
Скопируй вывод в C:\Users\<юзер>\.ssh\authorized_keys на ПК.

Фоновый режим
-------------
Чтобы Android не усыплял Termux:
       termux-wake-lock
И отключи оптимизацию батареи для Termux (настройки Android).

Если bridge не запускается
--------------------------
start.sh сам пробует сначала статический bridge (GOOS=linux), а при неудаче -
PIE-фолбэк bridge-pie (GOOS=android, требует /system/bin/linker64).
Сообщение "пробую PIE-фолбэк" означает, что статик устройство не взяло.
Фолбэк есть только в arm64-пакете: android/arm + PIE требует cgo/NDK.

Обратный доступ (доступ к телефону с ПК)
----------------------------------------
Пакет содержит и agent. Чтобы дотянуться до телефона извне:
       pkg install openssh && sshd          # Termux sshd слушает 8022
       ~/ssh-bridge/agent -relay <RELAY_URL> -tunnel <ID> \
           -master <MASTER> -target 127.0.0.1:8022
А на ПК: ssh -p 2222 u0_aXXX@127.0.0.1
