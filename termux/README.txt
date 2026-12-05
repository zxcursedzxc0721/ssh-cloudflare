ssh-bridge в Termux (Android)
=============================

Схема: телефон (client + ssh-клиент) -> Cloudflare Worker -> server на домашнем
ПК -> локальный sshd. Входящие порты и белый IP не нужны.

Один ключ
---------
Нужен один общий ключ из 64 hex-символов. Он задаёт tunnel_id и является
секретом. Один и тот же ключ указывается на ПК (server) и на телефоне (client).

Сгенерировать ключ можно на ПК:
    openssl rand -hex 32
или в PowerShell:
    $b = New-Object byte[] 32
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    $rng.GetBytes($b)
    ($b | ForEach-Object { $_.ToString("x2") }) -join ""

Установка
---------
1. Установите SSH-клиент:
       pkg install openssh
2. Распакуйте архив и запустите установщик:
       sh install.sh
3. Заполните конфиг:
       nano ~/ssh-bridge/config.env
   Нужны RELAY_URL и SSH_BRIDGE_KEY.
4. Запустите клиент (держите Termux открытым):
       sh ~/ssh-bridge/start.sh
   Или в фоне:
       nohup sh ~/ssh-bridge/start.sh >/dev/null 2>&1 &
5. Подключитесь:
       ssh -p 2222 <user>@127.0.0.1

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

Если client не запускается
--------------------------
start.sh сначала пробует обычный client (GOOS=linux), затем PIE-фолбэк
client-pie (GOOS=android, /system/bin/linker64). Сообщение «использую
PIE-фолбэк» — это нормально. PIE-фолбэк есть только в arm64-архиве.

Доступ к самому телефону
------------------------
В архиве есть server. Им можно открыть доступ к Termux-sshd (порт 8022):
       pkg install openssh && sshd
       ~/ssh-bridge/server -relay "$RELAY_URL" -key "$SSH_BRIDGE_KEY" \
           -target 127.0.0.1:8022
Затем с другой машины запустите client с тем же ключом и подключитесь:
       ssh -p 2222 <user>@127.0.0.1
