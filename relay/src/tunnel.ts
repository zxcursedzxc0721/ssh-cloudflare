import type { Env } from "./env";
import { normalizeKey, tunnelIdForKey } from "./auth";

type Role = "server" | "client";

/** Сколько ждём hello от нового сокета, чтобы он не висел вечно. */
const HELLO_TIMEOUT_MS = 10_000;
/** Защита Durable Object от разрастания количества сокетов. */
const MAX_SOCKETS = 32;
const MAX_CONTROL_BYTES = 4 * 1024;
const MAX_DATA_BYTES = 1024 * 1024;

/**
 * Состояние одного WebSocket — хранится в attachment (переживает hibernation).
 * tid — tunnel id, записывается при upgrade; остальное — при hello.
 */
interface SockState {
  tid?: string;
  authed?: boolean;
  role?: Role;
  paired?: boolean;
  /** сокет закрывается (kick/replaced) — не участвовать в pairing/forwarding */
  closing?: boolean;
  /** Дедлайн hello для неавторизованного сокета. */
  helloDeadline?: number;
}

/**
 * Протокол (текстовые кадры = JSON, бинарные = данные SSH):
 *   C→S  {"v":2,"role":"server","key":"<64 hex>"} — hello сервера
 *   C→S  {"v":2,"role":"client","key":"<64 hex>"} — hello клиента
 *   S→C  {"v":2,"ok":true} | {"v":2,"ok":false,"error":"..."}
 *   S→C  {"v":2,"event":"paired"}                 — пара готова
 *   S→C  {"v":2,"event":"peer_closed"}            — пир отключился
 *   C→S  {"v":2,"ping":true} → S→C {"v":2,"pong":true}
 *
 * Один ключ задаёт tunnel_id и является общим секретом. Релей не хранит
 * ключи: он проверяет, что SHA-256(domain + key) начинается с tunnel_id.
 * Takeover: повторное подключение того же role вытесняет старый сокет.
 */
function send(ws: WebSocket, obj: unknown): void {
  try {
    ws.send(JSON.stringify(obj));
  } catch {
    /* сокет уже закрыт */
  }
}

function closeSock(ws: WebSocket, code: number, reason: string, obj?: unknown): void {
  if (obj) send(ws, obj);
  try {
    ws.close(code, reason);
  } catch {
    /* ignore */
  }
}

export class Tunnel {
  private state: DurableObjectState;
  private env: Env;

  constructor(state: DurableObjectState, env: Env) {
    this.state = state;
    this.env = env;
  }

  /** Принимает WebSocket-upgrade от сервера или клиента */
  async fetch(req: Request): Promise<Response> {
    const upgrade = req.headers.get("Upgrade");
    if (!upgrade || upgrade.toLowerCase() !== "websocket") {
      return new Response("websocket upgrade required\n", { status: 426 });
    }
    if (this.state.getWebSockets().length >= MAX_SOCKETS) {
      return new Response("too many connections\n", { status: 429 });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    if (!client || !server) {
      return new Response("websocket pair failed\n", { status: 500 });
    }
    // hibernation API: сокет переживает выгрузку DO из памяти
    this.state.acceptWebSocket(server);
    // tunnel id — из заголовка Worker'а; нужен для проверки ключа при hello
    const tid = req.headers.get("x-tunnel-id") ?? undefined;
    try {
      server.serializeAttachment({
        tid,
        helloDeadline: Date.now() + HELLO_TIMEOUT_MS,
      } satisfies SockState);
    } catch {
      /* сокет уже закрыт */
    }
    await this.scheduleAlarm();
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const st = this.st(ws);

    // ещё не авторизован — ждём hello (только текстовый JSON)
    if (!st || !st.authed) {
      if (typeof message !== "string") {
        closeSock(ws, 4400, "hello must be a text frame");
        return;
      }
      if (message.length > MAX_CONTROL_BYTES) {
        closeSock(ws, 4400, "hello too large");
        return;
      }
      await this.handleHello(ws, st, message);
      return;
    }

    // авторизован: текст = служебные кадры
    if (typeof message === "string") {
      if (message.length > MAX_CONTROL_BYTES) {
        closeSock(ws, 4400, "control frame too large");
        return;
      }
      let obj: unknown;
      try {
        obj = JSON.parse(message);
      } catch {
        closeSock(ws, 4400, "invalid control frame");
        return;
      }
      if ((obj as { ping?: unknown }).ping === true) {
        send(ws, { v: 2, pong: true });
        return;
      }
      closeSock(ws, 4400, "unexpected control frame");
      return;
    }

    if (message.byteLength > MAX_DATA_BYTES) {
      closeSock(ws, 4400, "data frame too large");
      return;
    }

    // бинарный кадр: форвард противоположному концу пары
    if (!st.paired) {
      closeSock(ws, 4402, "not paired");
      return;
    }
    const peer = this.peerOf(ws, st);
    if (!peer) {
      closeSock(ws, 4403, "peer gone");
      return;
    }
    try {
      peer.send(message);
    } catch {
      closeSock(ws, 4403, "peer gone");
    }
  }

  webSocketClose(ws: WebSocket): void {
    void this.onLeave(ws);
  }

  webSocketError(ws: WebSocket): void {
    void this.onLeave(ws);
  }

  /** Alarm: закрывает сокеты, которые не прислали hello. */
  async alarm(): Promise<void> {
    const now = Date.now();
    for (const s of this.state.getWebSockets()) {
      const st = this.st(s);
      if (!st || st.authed || st.closing) continue;
      if (st.helloDeadline !== undefined && st.helloDeadline <= now) {
        this.setSt(s, { ...st, closing: true });
        closeSock(s, 4400, "hello timeout");
      }
    }
    await this.scheduleAlarm();
  }

  // ---------- internals ----------

  private st(ws: WebSocket): SockState | undefined {
    const v = ws.deserializeAttachment() as SockState | null | undefined;
    return v ?? undefined;
  }

  private setSt(ws: WebSocket, st: SockState): void {
    try {
      ws.serializeAttachment(st);
    } catch {
      /* сокет уже закрыт */
    }
  }

  private async handleHello(ws: WebSocket, st: SockState | undefined, raw: string): Promise<void> {
    const tid = st?.tid;
    if (!tid) {
      closeSock(ws, 4400, "missing tunnel id", { v: 2, ok: false, error: "protocol" });
      return;
    }

    let msg: { role?: unknown; key?: unknown };
    try {
      msg = JSON.parse(raw);
    } catch {
      closeSock(ws, 4400, "bad hello");
      return;
    }

    const role = msg.role;
    if (role !== "server" && role !== "client") {
      closeSock(ws, 4400, "bad role", { v: 2, ok: false, error: "bad role" });
      return;
    }

    const key = normalizeKey(msg.key);
    if (!key) {
      closeSock(ws, 4401, "bad key", { v: 2, ok: false, error: "bad key" });
      return;
    }
    const wantTid = await tunnelIdForKey(key);
    if (wantTid !== tid.toLowerCase()) {
      closeSock(ws, 4401, "key does not match tunnel", {
        v: 2,
        ok: false,
        error: "bad key",
      });
      return;
    }

    // Один сервер и один клиент на туннель: новый вытесняет старый.
    for (const s of this.state.getWebSockets()) {
      if (s === ws) continue;
      const o = this.st(s);
      if (o && o.authed && !o.closing && o.role === role) this.kick(s);
    }

    this.setSt(ws, { tid, authed: true, role });
    send(ws, { v: 2, ok: true });
    await this.scheduleAlarm();
    this.evaluatePairing();
  }

  /** Если в DO есть авторизованные server и client — объявляем сессию. */
  private evaluatePairing(): void {
    let server: WebSocket | undefined;
    let client: WebSocket | undefined;

    for (const s of this.state.getWebSockets()) {
      const st = this.st(s);
      if (!st || !st.authed || st.closing) continue;
      if (st.role === "server" && !st.paired) server = s;
      if (st.role === "client" && !st.paired) client = s;
    }
    if (!server || !client) return;

    const sst = this.st(server)!;
    const cst = this.st(client)!;
    this.setSt(server, { ...sst, paired: true });
    this.setSt(client, { ...cst, paired: true });
    send(server, { v: 2, event: "paired" });
    send(client, { v: 2, event: "paired" });
  }

  private peerOf(ws: WebSocket, st: SockState): WebSocket | undefined {
    const want: Role = st.role === "server" ? "client" : "server";
    for (const s of this.state.getWebSockets()) {
      if (s === ws) continue;
      const o = this.st(s);
      if (o && o.authed && !o.closing && o.role === want && o.paired) return s;
    }
    return undefined;
  }

  /** Сокет ушёл: сообщаем пиру peer_closed и сбрасываем paired. */
  private async onLeave(ws: WebSocket): Promise<void> {
    const st = this.st(ws);
    if (st && st.authed) {
      const want: Role = st.role === "server" ? "client" : "server";
      if (st.paired) {
        for (const s of this.state.getWebSockets()) {
          if (s === ws) continue;
          const o = this.st(s);
          if (!o || !o.authed || o.closing || o.role !== want) continue;
          send(s, { v: 2, event: "peer_closed" });
          this.setSt(s, { ...o, paired: false });
        }
      }
      this.setSt(ws, { ...st, paired: false, closing: true });
    }
    this.evaluatePairing();
  }

  /** Ставит alarm на ближайший дедлайн hello. */
  private async scheduleAlarm(): Promise<void> {
    let next = Infinity;
    const now = Date.now();

    for (const s of this.state.getWebSockets()) {
      const st = this.st(s);
      if (!st || st.authed || st.closing) continue;
      if (st.helloDeadline !== undefined) next = Math.min(next, st.helloDeadline);
    }

    if (next === Infinity) {
      await this.state.storage.deleteAlarm();
    } else {
      await this.state.storage.setAlarm(Math.max(now + 1, next));
    }
  }

  private kick(ws: WebSocket): void {
    const st = this.st(ws);
    if (st) this.setSt(ws, { ...st, closing: true });
    try {
      ws.close(4410, "replaced");
    } catch {
      /* ignore */
    }
  }
}
