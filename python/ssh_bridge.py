#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""ssh-bridge — Python-клиент моста SSH через Cloudflare Worker.

Полная замена Go-бинарников cmd/agent и cmd/bridge. Только стандартная
библиотека Python 3.8+ — на телефоне ставится одним файлом, без pip.

Роли:
  agent  — на домашнем ПК: исходящий WebSocket к релею, yamux-сервер,
           дозвон до локального sshd (127.0.0.1:22).
  bridge — на машине подключения: слушает локальный TCP (127.0.0.1:2222),
           yamux-клиент через релей.
  token  — выводит токен туннеля из мастер-токена (HMAC-SHA256).

Примеры:
  python ssh_bridge.py agent  -relay https://relay -tunnel myhomemain -master <OWNER>
  python ssh_bridge.py bridge -relay https://relay -tunnel myhomemain -session-key <KEY>
  python ssh_bridge.py token  -master <OWNER> -tunnel myhomemain
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import hmac
import json
import logging
import os
import random
import re
import secrets
import socket
import ssl
import struct
import sys
import threading
import time
import urllib.parse

__version__ = "1.1.0"

log = logging.getLogger("ssh-bridge")

# WebSocket-опкоды
OP_TEXT, OP_BINARY, OP_CLOSE, OP_PING, OP_PONG = 0x1, 0x2, 0x8, 0x9, 0xA
WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

# Коды закрытия (диапазон 4000-4999 зарезервирован под приложение)
CLOSE_NORMAL = 1000
CLOSE_PROTOCOL = 4400
CLOSE_BAD_TOKEN = 4401
CLOSE_NOT_PAIRED = 4402
CLOSE_PEER_GONE = 4403
CLOSE_REPLACED = 4410
CLOSE_RELAY_CONFIG = 1011


class WSClosed(Exception):
    """Соединение WebSocket закрыто (код + причина)."""

    def __init__(self, code: int, reason: str = ""):
        super().__init__(f"ws closed {code} {reason}".strip())
        self.code = code
        self.reason = reason


class BridgeError(Exception):
    """Базовая ошибка клиента."""


class RelayError(BridgeError):
    """Релей отклонил подключение (hello)."""


class ProtocolError(BridgeError):
    """Нарушение протокола релея или yamux."""


class SessionClosed(BridgeError):
    """yamux-сессия закрыта."""


class StreamClosed(BridgeError):
    """Поток закрыт для записи / сброшен."""


# ===========================================================================
#  WebSocket (RFC 6455) — клиент поверх TCP/TLS, только стандартная библиотека
# ===========================================================================


class WebSocket:
    """Клиент WebSocket: один поток чтения, запись под замком."""

    def __init__(self, sock: socket.socket, url: str):
        self.sock = sock
        self.url = url
        self._wlock = threading.Lock()
        self._closed = False
        self._rxbuf = bytearray()
        self.close_code: int | None = None
        self.close_reason = ""

    # ---------- построение ----------

    @classmethod
    def connect(cls, url: str, timeout: float = 15.0) -> "WebSocket":
        parts = urllib.parse.urlsplit(url)
        if parts.scheme not in ("ws", "wss"):
            raise BridgeError(f"неподдерживаемая схема URL: {parts.scheme}")
        host = parts.hostname
        if not host:
            raise BridgeError(f"нет хоста в URL: {url}")
        port = parts.port or (443 if parts.scheme == "wss" else 80)
        path = parts.path or "/"
        if parts.query:
            path += "?" + parts.query

        raw = socket.create_connection((host, port), timeout=timeout)
        try:
            if parts.scheme == "wss":
                ctx = ssl.create_default_context()
                sock = ctx.wrap_socket(raw, server_hostname=host)
            else:
                sock = raw
            sock.settimeout(timeout)
            ws = cls(sock, url)
            ws._handshake(host, port, path)
            sock.settimeout(None)  # дальше блокирующее чтение
            return ws
        except Exception:
            try:
                raw.close()
            except Exception:
                pass
            raise

    def _handshake(self, host: str, port: int, path: str) -> None:
        key = base64.b64encode(secrets.token_bytes(16)).decode("ascii")
        host_hdr = host if (self.url.startswith("ws://") and port == 80) or (
            self.url.startswith("wss://") and port == 443
        ) else f"{host}:{port}"
        req = (
            f"GET {path} HTTP/1.1\r\n"
            f"Host: {host_hdr}\r\n"
            f"Upgrade: websocket\r\n"
            f"Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\n"
            f"Sec-WebSocket-Version: 13\r\n"
            f"\r\n"
        )
        self.sock.sendall(req.encode("ascii"))

        # Читаем заголовок ответа по CRLF CRLF
        head = bytearray()
        while b"\r\n\r\n" not in head:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise BridgeError("ws: соединение закрыто при handshake")
            head += chunk
            if len(head) > 65536:
                raise BridgeError("ws: слишком большой заголовок ответа")
        raw_head, _rest = bytes(head).split(b"\r\n\r\n", 1)
        # _rest может содержать первые байты первого кадра — сохраняем
        self._rxbuf += bytes(head)[len(raw_head) + 4:]

        lines = raw_head.decode("latin-1").split("\r\n")
        status = lines[0]
        if " 101 " not in status + " ":
            raise BridgeError(f"ws: ожидали 101, получили: {status}")
        headers = {}
        for line in lines[1:]:
            if ":" in line:
                k, v = line.split(":", 1)
                headers[k.strip().lower()] = v.strip()
        expect = base64.b64encode(
            hashlib.sha1((key + WS_GUID).encode("ascii")).digest()
        ).decode("ascii")
        if headers.get("sec-websocket-accept") != expect:
            raise BridgeError("ws: неверный Sec-WebSocket-Accept")

    # ---------- приём ----------

    def _read_exact(self, n: int) -> bytes:
        while len(self._rxbuf) < n:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise WSClosed(self.close_code or 1006, self.close_reason or "eof")
            self._rxbuf += chunk
        out = bytes(self._rxbuf[:n])
        del self._rxbuf[:n]
        return out

    def recv(self) -> tuple[int, bytes]:
        """Следующий кадр данных (TEXT/BINARY). Ping/pong/close обрабатываются сами."""
        frag_op = 0
        frag = bytearray()
        while True:
            b0, b1 = self._read_exact(2)
            fin = b0 & 0x80
            op = b0 & 0x0F
            masked = b1 & 0x80
            ln = b1 & 0x7F
            if ln == 126:
                ln = struct.unpack("!H", self._read_exact(2))[0]
            elif ln == 127:
                ln = struct.unpack("!Q", self._read_exact(8))[0]
            if ln > 64 * 1024 * 1024:
                raise ProtocolError(f"ws: кадр слишком большой ({ln})")
            mask = self._read_exact(4) if masked else b""
            payload = self._read_exact(ln) if ln else b""
            if mask:
                payload = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))

            if op == OP_PING:
                self._send_frame(OP_PONG, payload)
                continue
            if op == OP_PONG:
                continue
            if op == OP_CLOSE:
                code, reason = 1005, ""
                if len(payload) >= 2:
                    code = struct.unpack("!H", payload[:2])[0]
                    reason = payload[2:].decode("utf-8", "replace")
                self.close_code, self.close_reason = code, reason
                self._closed = True
                self._shutdown_sock()
                raise WSClosed(code, reason)
            if op == OP_TEXT or op == OP_BINARY:
                if frag_op:
                    raise ProtocolError("ws: новый кадр данных при незакрытом фрагменте")
                if fin:
                    return op, payload
                frag_op, frag = op, bytearray(payload)
                continue
            if op == 0x0:  # CONT
                if not frag_op:
                    raise ProtocolError("ws: неожиданный continuation")
                frag += payload
                if fin:
                    return frag_op, bytes(frag)
                continue
            raise ProtocolError(f"ws: неизвестный опкод {op}")

    # ---------- отправка ----------

    def _send_frame(self, op: int, payload: bytes = b"") -> None:
        if self._closed:
            raise WSClosed(self.close_code or 1006, "closed")
        mask = secrets.token_bytes(4)
        n = len(payload)
        hdr = bytearray()
        hdr.append(0x80 | op)
        if n < 126:
            hdr.append(0x80 | n)
        elif n < 65536:
            hdr.append(0x80 | 126)
            hdr += struct.pack("!H", n)
        else:
            hdr.append(0x80 | 127)
            hdr += struct.pack("!Q", n)
        hdr += mask
        body = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        with self._wlock:
            self.sock.sendall(bytes(hdr) + body)

    def send_text(self, text: str) -> None:
        self._send_frame(OP_TEXT, text.encode("utf-8"))

    def send_binary(self, data: bytes) -> None:
        self._send_frame(OP_BINARY, data)

    def close(self, code: int = CLOSE_NORMAL, reason: str = "") -> None:
        if self._closed:
            return
        try:
            payload = struct.pack("!H", code) + reason.encode("utf-8")[:120]
            self._send_frame(OP_CLOSE, payload)
        except Exception:
            pass
        self.close_code, self.close_reason = code, reason
        self._closed = True
        self._shutdown_sock()

    def _shutdown_sock(self) -> None:
        try:
            self.sock.shutdown(socket.SHUT_RDWR)
        except Exception:
            pass
        try:
            self.sock.close()
        except Exception:
            pass


# ===========================================================================
#  Клиент релея: URL, токены, handshake hello → ok, ожидание paired
# ===========================================================================

PROTOCOL_VERSION = 1


def resolve_url(relay: str, tunnel: str) -> str:
    """http(s):// → ws(s):// + /t/<tunnel> (зеркало relayclient.ResolveURL)."""
    u = relay.strip().rstrip("/")
    if u.startswith("http://"):
        u = "ws://" + u[len("http://"):]
    elif u.startswith("https://"):
        u = "wss://" + u[len("https://"):]
    elif u.startswith("ws://") or u.startswith("wss://"):
        pass
    elif not u:
        raise BridgeError("relay URL is empty")
    else:
        raise BridgeError(f"relay URL must be http(s):// or ws(s)://, got {relay!r}")
    if not tunnel:
        raise BridgeError("tunnel id is empty")
    if not _valid_tunnel(tunnel):
        raise BridgeError("tunnel id must be 8..64 chars [A-Za-z0-9_-]")
    return u + "/t/" + tunnel


_TUNNEL_RE = re.compile(r"^[A-Za-z0-9_-]{8,64}$")


def _valid_tunnel(tunnel: str) -> bool:
    return bool(_TUNNEL_RE.match(tunnel or ""))


def _parse_host_port(value: str, default_port: int) -> tuple[str, int]:
    """host:port, [IPv6]:port или голый IPv6 с default_port."""
    v = (value or "").strip()
    if not v:
        raise ValueError("пустой адрес")
    if v.startswith("["):
        host, sep, rest = v[1:].partition("]")
        if not sep:
            raise ValueError("незакрытый [")
        if rest.startswith(":"):
            return host, int(rest[1:])
        if rest:
            raise ValueError("мусор после ]")
        return host, default_port
    if v.count(":") == 1:
        host, port = v.rsplit(":", 1)
        return host, int(port)
    if v.count(":") > 1:
        # Голый IPv6 без порта — порт по умолчанию.
        return v, default_port
    return v, default_port


def derive_token(master: str, tunnel: str) -> str:
    """Owner-токен туннеля = HMAC-SHA256(owner secret, tunnel_id) в hex."""
    return hmac.new(master.encode("utf-8"), tunnel.encode("utf-8"),
                    hashlib.sha256).hexdigest()


def derive_session_token(key: str, tunnel: str) -> str:
    """Сессионный токен = HMAC-SHA256(key, "session:" + tunnel_id)."""
    return hmac.new(key.encode("utf-8"), ("session:" + tunnel).encode("utf-8"),
                    hashlib.sha256).hexdigest()


def resolve_token(token: str, master: str, tunnel: str) -> str:
    """Выбор owner-токена: -master (выводит per-tunnel) либо -token as-is."""
    if master:
        if not tunnel:
            raise BridgeError("для -master нужен -tunnel")
        return derive_token(master, tunnel)
    if token:
        return token
    raise BridgeError("нужен -token (owner-токен) или -master (owner-секрет)")


def resolve_session_key(value: str, allow_auto: bool) -> str:
    """Разбирает -session-key: auto/ask/off/значение (мин. 12 символов)."""
    v = (value or "").strip()
    if not v or v == "off":
        return ""
    if v == "auto":
        if not allow_auto:
            raise BridgeError("session key: 'auto' доступен только агенту")
        return secrets.token_urlsafe(16)
    if v == "ask":
        try:
            v = input("Введите сессионный ключ (Enter — сгенерировать): ").strip()
        except EOFError:
            v = ""
        if not v:
            return secrets.token_urlsafe(16)
    if len(v) < 12:
        raise BridgeError("session key: минимум 12 символов")
    return v


class RelayConn:
    """Открытое WS-соединение с релеем после успешного hello."""

    def __init__(self, ws: WebSocket):
        self.ws = ws

    @classmethod
    def dial(cls, relay: str, tunnel: str, token: str, session: str,
             role: str, timeout: float = 15.0) -> "RelayConn":
        if not token and not session:
            raise RelayError("relay token/session is empty")
        url = resolve_url(relay, tunnel)
        ws = WebSocket.connect(url, timeout=timeout)
        # WebSocket.connect снимает таймаут после handshake — возвращаем
        # его на время обмена hello/ok, чтобы не зависнуть навсегда.
        ws.sock.settimeout(timeout)
        body = {"v": PROTOCOL_VERSION, "role": role}
        if token:
            body["token"] = token
        if session:
            body["session"] = session
        hello = json.dumps(body)
        try:
            ws.send_text(hello)
            op, data = ws.recv()
        except (TimeoutError, socket.timeout):
            ws.close(CLOSE_PROTOCOL, "hello timeout")
            raise RelayError("hello: таймаут ожидания ответа релея")
        except Exception:
            ws.close(CLOSE_PROTOCOL, "hello failed")
            raise
        if op != OP_TEXT:
            ws.close(CLOSE_PROTOCOL, "expected text handshake reply")
            raise RelayError(f"handshake: ожидали текстовый кадр, получили опкод {op}")
        try:
            ctrl = json.loads(data.decode("utf-8"))
        except Exception:
            ws.close(CLOSE_PROTOCOL, "bad handshake reply")
            raise RelayError("handshake: не удалось разобрать ответ")
        if ctrl.get("ok") is not True:
            reason = str(ctrl.get("error") or "rejected")
            ws.close(CLOSE_BAD_TOKEN, "rejected")
            raise RelayError(f"relay rejected hello: {reason}")
        # Handshake завершён — дальше блокирующее чтение (без таймаута),
        # таймаут ожидания пары задаётся отдельно в wait_paired().
        ws.sock.settimeout(None)
        return cls(ws)

    def wait_paired(self, timeout: float | None) -> None:
        """Ждёт событие paired. timeout=None — без таймаута (роль agent)."""
        if timeout is not None:
            self.ws.sock.settimeout(timeout)
        try:
            while True:
                try:
                    op, data = self.ws.recv()
                except (TimeoutError, socket.timeout):
                    self.ws.close(CLOSE_NOT_PAIRED, "timeout: agent offline")
                    raise RelayError("timeout: агент не подключился")
                if op != OP_TEXT:
                    self.ws.close(CLOSE_PROTOCOL, "expected text")
                    raise ProtocolError("текстовый кадр ожидается до paired")
                ctrl = self.loads(data)
                if ctrl.get("event") == "paired":
                    return
                # peer_closed до paired — просто ждём дальше
        finally:
            if timeout is not None:
                try:
                    self.ws.sock.settimeout(None)
                except Exception:
                    pass

    @staticmethod
    def loads(data: bytes) -> dict:
        try:
            obj = json.loads(data.decode("utf-8"))
        except Exception:
            raise ProtocolError("не удалось разобрать служебный кадр")
        return obj if isinstance(obj, dict) else {}

    def send_text(self, obj: dict) -> None:
        self.ws.send_text(json.dumps(obj))

    def send_binary(self, data: bytes) -> None:
        self.ws.send_binary(data)

    def close(self, code: int = CLOSE_NORMAL, reason: str = "") -> None:
        self.ws.close(code, reason)


# ===========================================================================
#  yamux — мультиплексирование потоков поверх байтового потока
#  Спека: hashicorp/yamux v0.1.2 (spec.md). Кадр 12 байт, big-endian.
# ===========================================================================

YM_VERSION = 0
YM_DATA, YM_WINDOW, YM_PING, YM_GOAWAY = 0, 1, 2, 3
YM_SYN, YM_ACK, YM_FIN, YM_RST = 0x1, 0x2, 0x4, 0x8
YM_INITIAL_WINDOW = 256 * 1024
YM_HDR = struct.Struct("!BBHII")  # version, type, flags, streamID, length
YM_MAX_CHUNK = 64 * 1024          # ограничиваем размер одного кадра данных

# Состояния потока (зеркало streamState из stream.go)
ST_INIT, ST_SYN_SENT, ST_SYN_RECV, ST_ESTABLISHED = 0, 1, 2, 3
ST_LOCAL_CLOSED, ST_REMOTE_CLOSED, ST_CLOSED, ST_RESET = 4, 5, 6, 7


class YamuxStream:
    """Логический поток внутри yamux-сессии (похож на net.Conn)."""

    def __init__(self, session: "YamuxSession", sid: int, state: int):
        self.session = session
        self.id = sid
        self.state = state
        self.send_window = YM_INITIAL_WINDOW
        self.recv_window = YM_INITIAL_WINDOW
        self.recv_buf = bytearray()
        self.cond = threading.Condition()
        self._fin_sent = False

    # ---------- внутреннее ----------

    def _send_flags(self) -> int:
        """Флаги для исходящего кадра + переход состояния (как sendFlags)."""
        with self.cond:
            if self.state == ST_INIT:
                self.state = ST_SYN_SENT
                return YM_SYN
            if self.state == ST_SYN_RECV:
                self.state = ST_ESTABLISHED
                return YM_ACK
            return 0

    def _process_flags(self, flags: int) -> None:
        """Обработка входящих ACK/FIN/RST (как processFlags)."""
        closed = False
        with self.cond:
            if flags & YM_ACK:
                if self.state == ST_SYN_SENT:
                    self.state = ST_ESTABLISHED
            if flags & YM_FIN:
                if self.state in (ST_SYN_SENT, ST_SYN_RECV, ST_ESTABLISHED):
                    self.state = ST_REMOTE_CLOSED
                elif self.state == ST_LOCAL_CLOSED:
                    self.state = ST_CLOSED
                    closed = True
            if flags & YM_RST:
                self.state = ST_RESET
                closed = True
            self.cond.notify_all()
        if closed:
            self.session._forget(self.id)

    def _on_data(self, payload: bytes, flags: int) -> None:
        self._process_flags(flags)
        if not payload:
            return
        with self.cond:
            if self.state == ST_RESET:
                return
            if len(payload) > self.recv_window:
                raise ProtocolError(
                    f"receive window exceeded (stream {self.id}): "
                    f"{len(payload)} > {self.recv_window}")
            self.recv_buf += payload
            self.recv_window -= len(payload)
            self.cond.notify_all()

    def _on_window(self, delta: int, flags: int) -> None:
        self._process_flags(flags)
        if delta:
            with self.cond:
                self.send_window += delta
                self.cond.notify_all()

    def _force_close(self) -> None:
        with self.cond:
            if self.state != ST_RESET:
                self.state = ST_CLOSED
            self.cond.notify_all()

    # ---------- API ----------

    def read(self, n: int = 65536) -> bytes:
        """Читает до n байт; b"" = EOF (FIN или закрытие сессии)."""
        with self.cond:
            while True:
                if self.recv_buf:
                    out = bytes(self.recv_buf[:n])
                    del self.recv_buf[:n]
                    # инкрементируем окно под тем же замком, что и приём,
                    # иначе входящий кадр может увидеть заниженное окно
                    self.recv_window += len(out)
                    break
                if self.state == ST_RESET:
                    raise StreamClosed(f"stream {self.id} reset")
                if self.state in (ST_REMOTE_CLOSED, ST_CLOSED):
                    return b""
                if self.session.is_closed():
                    return b""
                self.cond.wait(1.0)
        if out:
            try:
                self.session._send_frame(YM_WINDOW, 0, self.id, len(out))
            except BridgeError:
                pass  # сессия уже умерла — просто отдаём прочитанное
        return out

    def write(self, data: bytes) -> int:
        """Пишет все байты; уважает send window пира."""
        view, total = memoryview(data), 0
        while total < len(view):
            with self.cond:
                while True:
                    if self.state in (ST_LOCAL_CLOSED, ST_CLOSED):
                        raise StreamClosed(f"stream {self.id} closed for write")
                    if self.state == ST_RESET:
                        raise StreamClosed(f"stream {self.id} reset")
                    if self.session.is_closed():
                        raise SessionClosed("сессия закрыта")
                    if self.send_window > 0:
                        break
                    self.cond.wait(1.0)
                chunk = min(self.send_window, len(view) - total, YM_MAX_CHUNK)
                flags = self._send_flags()
                self.send_window -= chunk
            self.session._send_frame(YM_DATA, flags, self.id, chunk,
                                     bytes(view[total:total + chunk]))
            total += chunk
        return total

    def close(self) -> None:
        """Half-close: отправляет FIN (зеркало sendClose в Go)."""
        with self.cond:
            if self.state in (ST_LOCAL_CLOSED, ST_CLOSED, ST_RESET):
                return  # уже закрыт/сброшен — повторный FIN не шлём
            # Сначала состояние, потом флаги: Go при state=LocalClosed
            # возвращает flags=0, поэтому кадр уходит чистым FIN.
            forget = False
            if self.state == ST_REMOTE_CLOSED:
                self.state = ST_CLOSED
                forget = True
            else:  # SYN_SENT / SYN_RECV / ESTABLISHED / INIT
                self.state = ST_LOCAL_CLOSED
            self._fin_sent = True
            self.cond.notify_all()
        try:
            self.session._send_frame(YM_WINDOW, YM_FIN, self.id, 0)
        except BridgeError:
            pass
        if forget:
            self.session._forget(self.id)

    def reset(self) -> None:
        with self.cond:
            if self.state in (ST_CLOSED, ST_RESET):
                return
            self.state = ST_RESET
            self.cond.notify_all()
        self.session._forget(self.id)
        try:
            self.session._send_frame(YM_WINDOW, YM_RST, self.id, 0)
        except BridgeError:
            pass


class YamuxSession:
    """Одна yamux-сессия поверх RelayConn (зеркало yamux.Session)."""

    def __init__(self, conn: RelayConn, client: bool):
        self.conn = conn
        self.streams: dict[int, YamuxStream] = {}
        self._slock = threading.Lock()
        self._accept: list[YamuxStream] = []
        self._acond = threading.Condition()
        self._next_id = 1 if client else 2
        self._buf = bytearray()
        self._wlock = threading.Lock()
        self._closed = False
        self._close_err: str | None = None
        self._remote_goaway = False
        self._pings: dict[int, threading.Event] = {}
        self._ping_id = 0
        self._alive = time.monotonic()
        self._reader = threading.Thread(target=self._read_loop,
                                        name="yamux-recv", daemon=True)
        self._reader.start()
        threading.Thread(target=self._keepalive, name="yamux-ka",
                         daemon=True).start()

    def is_closed(self) -> bool:
        return self._closed

    # ---------- исходящие кадры ----------

    def _send_frame(self, mtype: int, flags: int, sid: int, length: int,
                    payload: bytes = b"") -> None:
        if self._closed:
            raise SessionClosed(self._close_err or "сессия закрыта")
        frame = YM_HDR.pack(YM_VERSION, mtype, flags, sid, length) + payload
        with self._wlock:
            if self._closed:
                raise SessionClosed(self._close_err or "сессия закрыта")
            self.conn.send_binary(frame)

    # ---------- открытие/приём потоков ----------

    def open_stream(self) -> YamuxStream:
        if self._closed:
            raise SessionClosed("сессия закрыта")
        if self._remote_goaway:
            raise SessionClosed("remote go away")
        with self._slock:
            sid = self._next_id
            self._next_id += 2
            st = YamuxStream(self, sid, ST_INIT)
            self.streams[sid] = st
        # SYN уходит как WindowUpdate с флагом SYN (как OpenStream в Go)
        self._send_frame(YM_WINDOW, st._send_flags(), sid, 0)
        return st

    def accept_stream(self, timeout: float | None = None) -> YamuxStream:
        deadline = None if timeout is None else time.monotonic() + timeout
        with self._acond:
            while not self._accept:
                if self._closed:
                    raise SessionClosed(self._close_err or "сессия закрыта")
                remaining = None
                if deadline is not None:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise TimeoutError("accept timeout")
                self._acond.wait(remaining)
            st = self._accept.pop(0)
        # ACK уходит как WindowUpdate с флагом ACK (как AcceptStream в Go)
        self._send_frame(YM_WINDOW, st._send_flags(), st.id, 0)
        return st

    def _forget(self, sid: int) -> None:
        with self._slock:
            self.streams.pop(sid, None)

    def _incoming(self, sid: int) -> YamuxStream:
        with self._slock:
            st = self.streams.get(sid)
            if st is None:
                st = YamuxStream(self, sid, ST_SYN_RECV)
                self.streams[sid] = st
                new = True
            else:
                new = False
        if new:
            with self._acond:
                self._accept.append(st)
                self._acond.notify_all()
        return st

    # ---------- приём ----------

    def _read_loop(self) -> None:
        try:
            while True:
                op, data = self.conn.ws.recv()
                if op == OP_TEXT:
                    ctrl = RelayConn.loads(data)
                    ev = ctrl.get("event")
                    if ev == "peer_closed":
                        raise SessionClosed("peer closed")
                    if ctrl.get("pong") or ctrl.get("ping"):
                        if ctrl.get("ping"):
                            try:
                                self.conn.send_text({"v": PROTOCOL_VERSION,
                                                     "pong": True})
                            except Exception:
                                pass
                        continue
                    # прочие служебные кадры игнорируем
                    continue
                self._buf += data
                self._process_buf()
        except WSClosed as e:
            self._shutdown(f"ws closed {e.code} {e.reason}".strip())
        except SessionClosed as e:
            self._shutdown(str(e))
        except BridgeError as e:
            self._shutdown(str(e))
        except Exception as e:  # noqa: BLE001 — любая ошибка роняет сессию
            self._shutdown(f"recv: {e}")

    def _process_buf(self) -> None:
        while True:
            if len(self._buf) < YM_HDR.size:
                return
            ver, mtype, flags, sid, length = YM_HDR.unpack_from(self._buf, 0)
            if ver != YM_VERSION:
                raise ProtocolError(f"invalid protocol version {ver}")
            if mtype < YM_DATA or mtype > YM_GOAWAY:
                raise ProtocolError(f"invalid msg type {mtype}")
            if mtype == YM_DATA:
                total = YM_HDR.size + length
                if len(self._buf) < total:
                    return
                payload = bytes(self._buf[YM_HDR.size:total])
                del self._buf[:total]
                self._on_frame(mtype, flags, sid, length, payload)
            else:
                del self._buf[:YM_HDR.size]
                self._on_frame(mtype, flags, sid, length, b"")

    def _on_frame(self, mtype: int, flags: int, sid: int, length: int,
                  payload: bytes) -> None:
        self._alive = time.monotonic()
        if mtype == YM_PING:
            if flags & YM_SYN:
                # Эхо: отвечаем ACK с тем же id (как handlePing в Go)
                try:
                    self._send_frame(YM_PING, YM_ACK, 0, length)
                except BridgeError:
                    pass
            else:
                ev = self._pings.pop(length, None)
                if ev:
                    ev.set()
            return
        if mtype == YM_GOAWAY:
            if length == 0:
                self._remote_goaway = True
            else:
                raise SessionClosed(f"go away code={length}")
            return

        # Data / WindowUpdate
        if flags & YM_SYN:
            st = self._incoming(sid)
        else:
            with self._slock:
                st = self.streams.get(sid)
            if st is None:
                return  # кадр для неизвестного потока — отбрасываем (как в Go)
        if mtype == YM_WINDOW:
            st._on_window(length, flags)
        else:
            st._on_data(payload, flags)

    # ---------- keepalive ----------

    def _keepalive(self) -> None:
        while not self._closed:
            time.sleep(15.0)
            if self._closed:
                return
            if time.monotonic() - self._alive > 45.0:
                self._shutdown("keepalive timeout")
                return
            self._ping_id += 1
            pid = self._ping_id
            ev = threading.Event()
            self._pings[pid] = ev
            try:
                self._send_frame(YM_PING, YM_SYN, 0, pid)
            except BridgeError:
                return
            if not ev.wait(30.0):
                self._pings.pop(pid, None)
                if time.monotonic() - self._alive > 45.0:
                    self._shutdown("keepalive timeout")
                    return

    # ---------- закрытие ----------

    def _shutdown(self, err: str) -> None:
        if self._closed:
            return
        self._closed = True
        self._close_err = err
        with self._slock:
            streams = list(self.streams.values())
            self.streams.clear()
        for st in streams:
            st._force_close()
        with self._acond:
            self._acond.notify_all()
        for ev in self._pings.values():
            ev.set()
        self._pings.clear()
        try:
            self.conn.close(CLOSE_NORMAL, "session closed")
        except Exception:
            pass
        log.debug("yamux: сессия закрыта (%s)", err)

    def close(self) -> None:
        if self._closed:
            return
        try:
            self._send_frame(YM_GOAWAY, 0, 0, 0)
        except BridgeError:
            pass
        self._shutdown("local close")


# ===========================================================================
#  Транспорт: байтовый поток yamux ↔ RelayConn (зеркало internal/wstransport)
# ===========================================================================


def _delay(attempt: int) -> float:
    """Backoff с джиттером ±50% (зеркало reconnect.Delay): 1s..30s."""
    if attempt < 0:
        attempt = 0
    shift = min(attempt, 5)
    base = 1 << shift  # 1s, 2s, 4s, 8s, 16s, 32s
    if base > 30:
        base = 30
    half = base / 2.0
    if half <= 0:
        return float(base)
    return half + random.random() * half


def _copy_bidir(a_read, a_write, a_half, a_close,
                b_read, b_write, b_half, b_close) -> None:
    """Двунаправленное копирование с half-close.

    Когда чтение с одной стороны закончилось (EOF), отправляем FIN только
    в этом направлении и продолжаем читать ответ. Полное закрытие — после
    завершения обеих копий. Так SSH не теряет хвост вывода.
    """
    errors: list[BaseException] = []
    closed = threading.Event()

    def _pump(src_read, dst_write, dst_half):
        try:
            while True:
                data = src_read(65536)
                if not data:
                    break
                dst_write(data)
        except Exception as e:  # noqa: BLE001 — обрыв стороны завершает копию
            errors.append(e)
        finally:
            try:
                dst_half()
            except Exception:
                pass

    t1 = threading.Thread(target=_pump, args=(a_read, b_write, b_half),
                          daemon=True)
    t2 = threading.Thread(target=_pump, args=(b_read, a_write, a_half),
                          daemon=True)
    t1.start()
    t2.start()

    # При ошибке будим вторую копию полным закрытием; при чистом EOF
    # спокойно ждём, пока противоположная сторона пришлёт свой FIN.
    while t1.is_alive() or t2.is_alive():
        t1.join(0.2)
        t2.join(0.2)
        if errors and not closed.is_set():
            closed.set()
            for fn in (a_close, b_close):
                try:
                    fn()
                except Exception:
                    pass

    for fn in (a_close, b_close):
        try:
            fn()
        except Exception:
            pass


# ===========================================================================
#  Роль agent — на домашнем ПК (yamux-сервер → sshd)
# ===========================================================================


def _agent_once(relay: str, tunnel: str, owner_token: str,
                session_token: str, target: str) -> bool:
    """Одно WS-подключение: handshake → paired → yamux-сервер. served=True."""
    conn = RelayConn.dial(relay, tunnel, owner_token, session_token, "agent")
    stop_hb = threading.Event()
    if session_token:
        threading.Thread(target=_relay_heartbeat, args=(conn, stop_hb),
                         name="relay-heartbeat", daemon=True).start()
    try:
        conn.wait_paired(None)  # первый bridge может прийти в любой момент

        sess = YamuxSession(conn, client=False)
        log.info("agent: туннель готов, жду SSH-потоков (yamux)")
        try:
            while not sess.is_closed():
                try:
                    stream = sess.accept_stream(timeout=1.0)
                except TimeoutError:
                    continue
                except SessionClosed:
                    break
                threading.Thread(target=_agent_handle_stream,
                                 args=(stream, target), daemon=True).start()
        finally:
            sess.close()
        return True
    except Exception:
        conn.close(CLOSE_NORMAL, "agent: handshake failed")
        raise
    finally:
        stop_hb.set()


def _relay_heartbeat(conn: RelayConn, stop: threading.Event) -> None:
    """Продлевает TTL сессионной регистрации на релее (каждые 20 с)."""
    while not stop.wait(20.0):
        try:
            conn.send_text({"v": PROTOCOL_VERSION, "ping": True})
        except Exception:
            return


def _agent_handle_stream(stream: YamuxStream, target: str) -> None:
    """Одна SSH-сессия: дозвон до sshd + двунаправленное копирование."""
    try:
        host, port_n = _parse_host_port(target, 22)
    except ValueError:
        log.info("agent: неверный -target %r (ожидается host:port)", target)
        stream.close()
        return
    try:
        remote = socket.create_connection((host, port_n), timeout=5.0)
    except Exception as e:  # noqa: BLE001
        log.info("agent: sshd %s недоступен: %s", target, e)
        stream.close()
        return
    remote.settimeout(None)
    log.info("agent: SSH-сессия открыта → %s", target)

    def _sock_read(n):
        return remote.recv(n)

    def _sock_write(data):
        remote.sendall(data)

    def _sock_half():
        try:
            remote.shutdown(socket.SHUT_WR)
        except Exception:
            pass

    def _sock_close():
        try:
            remote.shutdown(socket.SHUT_RDWR)
        except Exception:
            pass
        try:
            remote.close()
        except Exception:
            pass

    _copy_bidir(_sock_read, _sock_write, _sock_half, _sock_close,
                stream.read, stream.write, stream.close, stream.close)
    log.info("agent: SSH-сессия закрыта (%s)", target)


def run_agent(args) -> int:
    tunnel = args.tunnel
    if not tunnel:
        log.error("agent: нужен -tunnel (или TUNNEL_ID)")
        return 1
    if not _valid_tunnel(tunnel):
        log.error("agent: tunnel id: нужно 8..64 символа [A-Za-z0-9_-]")
        return 1
    try:
        owner_token = resolve_token(args.token, args.master, tunnel)
        session_key = resolve_session_key(args.session_key, allow_auto=True)
    except BridgeError as e:
        log.error("agent: %s", e)
        return 1
    session_token = derive_session_token(session_key, tunnel) if session_key else ""

    if session_token:
        log.info("agent: session key: %s", session_key)
        log.info("agent: на клиенте: -tunnel %s -session-key %s", tunnel, session_key)
    else:
        log.info("agent: session key выключен, работаю в legacy-режиме")

    log.info("agent: relay=%s tunnel=%s target=%s", args.relay, tunnel, args.target)
    attempt = 0
    while True:
        start = time.monotonic()
        served = False
        try:
            served = _agent_once(args.relay, tunnel, owner_token,
                                 session_token, args.target)
        except BridgeError as e:
            log.info("agent: %s", e)
        except Exception as e:  # noqa: BLE001
            log.info("agent: %s", e)
        if served or time.monotonic() - start > 30.0:
            attempt = 0
        d = _delay(attempt)
        attempt += 1
        log.info("agent: переподключение через %.1fs", d)
        time.sleep(d)


# ===========================================================================
#  Роль bridge — на машине подключения (yamux-клиент ← TCP-слушатель)
# ===========================================================================


class _Hub:
    """Текущая yamux-сессия, которой делятся обработчики TCP."""

    def __init__(self):
        self._lock = threading.Lock()
        self._sess: YamuxSession | None = None

    def set(self, sess: YamuxSession | None) -> None:
        with self._lock:
            self._sess = sess

    def get(self) -> YamuxSession | None:
        with self._lock:
            s = self._sess
            if s is not None and not s.is_closed():
                return s
            return None


def _bridge_establish(relay: str, tunnel: str, owner_token: str,
                      session_token: str, wait: float) -> YamuxSession:
    conn = RelayConn.dial(relay, tunnel, owner_token, session_token, "client")
    try:
        conn.wait_paired(wait)
    except BridgeError:
        conn.close(CLOSE_NOT_PAIRED, "timeout: agent offline")
        raise
    return YamuxSession(conn, client=True)


def _bridge_session_manager(relay: str, tunnel: str, owner_token: str,
                            session_token: str, wait: float, hub: _Hub) -> None:
    attempt = 0
    while True:
        try:
            sess = _bridge_establish(relay, tunnel, owner_token,
                                     session_token, wait)
        except Exception as e:  # noqa: BLE001 — OSError/TLS/DNS тоже ретраим
            log.info("bridge: туннель не готов: %s", e)
            d = _delay(attempt)
            attempt += 1
            log.info("bridge: повтор через %.1fs", d)
            time.sleep(d)
            continue
        attempt = 0
        hub.set(sess)
        log.info("bridge: туннель готов (yamux)")
        while not sess.is_closed():
            time.sleep(0.25)
        hub.set(None)
        sess.close()
        log.info("bridge: туннель оборван, переподключаюсь")


def _bridge_handle_conn(local: socket.socket, hub: _Hub, wait: float) -> None:
    peer = "?"
    try:
        peer = str(local.getpeername())
    except Exception:
        pass
    try:
        deadline = time.monotonic() + wait
        sess = None
        while sess is None:
            sess = hub.get()
            if sess is not None:
                break
            if time.monotonic() > deadline:
                log.info("bridge: %s: туннель офлайн (агент не подключился)", peer)
                return
            time.sleep(0.1)

        stream = sess.open_stream()
        log.info("bridge: сессия с %s открыта", peer)

        def _sock_read(n):
            return local.recv(n)

        def _sock_write(data):
            local.sendall(data)

        def _sock_half():
            try:
                local.shutdown(socket.SHUT_WR)
            except Exception:
                pass

        def _sock_close():
            try:
                local.shutdown(socket.SHUT_RDWR)
            except Exception:
                pass
            try:
                local.close()
            except Exception:
                pass

        _copy_bidir(_sock_read, _sock_write, _sock_half, _sock_close,
                    stream.read, stream.write, stream.close, stream.close)
        log.info("bridge: сессия с %s закрыта", peer)
    except Exception as e:  # noqa: BLE001
        log.info("bridge: %s: %s", peer, e)
    finally:
        try:
            local.close()
        except Exception:
            pass


def run_bridge(args) -> int:
    tunnel = args.tunnel
    if not tunnel:
        log.error("bridge: нужен -tunnel (или TUNNEL_ID)")
        return 1
    if not _valid_tunnel(tunnel):
        log.error("bridge: tunnel id: нужно 8..64 символа [A-Za-z0-9_-]")
        return 1
    if args.wait <= 0:
        log.error("bridge: -wait должен быть больше нуля")
        return 1

    try:
        session_key = resolve_session_key(args.session_key, allow_auto=False)
        if session_key:
            owner_token, session_token = "", derive_session_token(session_key, tunnel)
            log.info("bridge: session key принят")
        else:
            owner_token = resolve_token(args.token, args.master, tunnel)
            session_token = ""
            log.info("bridge: legacy-режим (owner-токен)")
    except BridgeError as e:
        log.error("bridge: %s (или укажи -session-key)", e)
        return 1

    try:
        host, port_n = _parse_host_port(args.listen, 2222)
    except ValueError:
        log.error("bridge: неверный -listen %r (ожидается host:port)", args.listen)
        return 1

    try:
        infos = socket.getaddrinfo(host, port_n, type=socket.SOCK_STREAM,
                                   flags=socket.AI_PASSIVE)
        family, socktype, proto, _canon, addr = infos[0]
        srv = socket.socket(family, socktype, proto)
    except OSError as e:
        log.error("bridge: listen %s: %s", args.listen, e)
        return 1
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    try:
        srv.bind(addr)
    except OSError as e:
        log.error("bridge: listen %s: %s", args.listen, e)
        return 1
    srv.listen(128)
    log.info("bridge: слушаю %s → relay=%s tunnel=%s", args.listen,
             args.relay, tunnel)

    hub = _Hub()
    threading.Thread(target=_bridge_session_manager,
                     args=(args.relay, tunnel, owner_token, session_token,
                           args.wait, hub),
                     daemon=True).start()

    try:
        while True:
            try:
                conn, _addr = srv.accept()
            except OSError as e:
                log.info("bridge: accept: %s", e)
                continue
            conn.settimeout(None)
            threading.Thread(target=_bridge_handle_conn,
                             args=(conn, hub, args.wait), daemon=True).start()
    except KeyboardInterrupt:
        log.info("bridge: остановлен пользователем")
        return 0


# ===========================================================================
#  CLI
# ===========================================================================


def _parse_duration(text: str) -> float:
    """Парсер длительности в стиле Go: 15s, 1m, 500ms, 1m30s."""
    t = text.strip()
    if not t:
        raise argparse.ArgumentTypeError("пустая длительность")
    sign = 1.0
    if t[0] in "+-":
        if t[0] == "-":
            sign = -1.0
        t = t[1:].strip()
    if not t:
        raise argparse.ArgumentTypeError("пустая длительность")
    if re.fullmatch(r"\d+(?:\.\d+)?", t):
        return sign * float(t)
    units = {"ns": 1e-9, "us": 1e-6, "µs": 1e-6, "ms": 1e-3,
             "s": 1.0, "m": 60.0, "h": 3600.0}
    parts = re.findall(r"(\d+(?:\.\d+)?)(ns|us|µs|ms|s|m|h)", t)
    if not parts or "".join(num + unit for num, unit in parts) != t:
        raise argparse.ArgumentTypeError(
            f"не удалось разобрать длительность: {text!r}")
    return sign * sum(float(num) * units[unit] for num, unit in parts)


def _add_common(p: argparse.ArgumentParser, session_default: str = "") -> None:
    p.add_argument("-relay", "--relay",
                   default=os.environ.get("RELAY_URL", "http://127.0.0.1:8787"),
                   help="URL релея (http(s):// или ws(s)://)")
    p.add_argument("-tunnel", "--tunnel",
                   default=os.environ.get("TUNNEL_ID", ""),
                   help="id туннеля (минимум 8 символов)")
    p.add_argument("-token", "--token",
                   default=os.environ.get("RELAY_TOKEN", ""),
                   help="owner-токен туннеля (только legacy)")
    p.add_argument("-master", "--master",
                   default=os.environ.get("SSH_BRIDGE_MASTER", ""),
                   help="owner-секрет: owner-токен будет выведен из него (HMAC)")
    p.add_argument("-session-key", "--session-key",
                   default=os.environ.get("SESSION_KEY", session_default),
                   help="временный ключ агента: auto | ask | off | значение")


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(
        prog="ssh_bridge.py",
        description="Python-клиент ssh-bridge: мост SSH через Cloudflare Worker.")
    ap.add_argument("--version", action="version", version=__version__)
    sub = ap.add_subparsers(dest="command", required=True)

    pa = sub.add_parser("agent", help="на домашнем ПК: принимает SSH-потоки")
    _add_common(pa, session_default="auto")
    pa.add_argument("-target", "--target",
                    default=os.environ.get("SSHD_TARGET", "127.0.0.1:22"),
                    help="адрес sshd, куда дозваниваться")

    pb = sub.add_parser("bridge", help="на машине подключения: слушает локальный TCP")
    _add_common(pb)
    pb.add_argument("-listen", "--listen",
                    default=os.environ.get("LISTEN_ADDR", "127.0.0.1:2222"),
                    help="адрес локального TCP-слушателя")
    pb.add_argument("-wait", "--wait", type=_parse_duration, default=15.0,
                    help="сколько ждать готовности туннеля (по умолчанию 15s)")

    pt = sub.add_parser("token", help="вывести токен туннеля из мастер-токена")
    pt.add_argument("-master", "--master",
                    default=os.environ.get("SSH_BRIDGE_MASTER", ""),
                    help="мастер-токен (AUTH_TOKEN релея)")
    pt.add_argument("-tunnel", "--tunnel",
                    default=os.environ.get("TUNNEL_ID", ""),
                    help="id туннеля")
    return ap


def main(argv: list[str] | None = None) -> int:
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(message)s",
        datefmt="%Y/%m/%d %H:%M:%S",
        stream=sys.stderr,
    )
    args = build_parser().parse_args(argv)

    if args.command == "token":
        if not args.master or not args.tunnel:
            log.error("нужны -master и -tunnel")
            return 1
        print(derive_token(args.master, args.tunnel))
        return 0
    if args.command == "agent":
        return run_agent(args)
    if args.command == "bridge":
        return run_bridge(args)
    return 2


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(130)
