import type { Env } from "./env";
import { expectedToken, tokenValid } from "./auth";

type Role = "agent" | "client";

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
}

/**
 * Протокол (текстовые кадры = JSON, бинарные = данные SSH):
 *   C→S  {"v":1,"role":"agent"|"client","token":"..."}   — hello (token = HMAC-туннеля)
 *   S→C  {"v":1,"ok":true} | {"v":1,"ok":false,"error":"..."}
 *   S→C  {"v":1,"event":"paired"}                         — оба авторизованы, сессия готова
 *   S→C  {"v":1,"event":"peer_closed"}                    — противоположный конец отключился
 *   C→S  {"v":1,"ping":true}  →  S→C {"v":1,"pong":true}
 *
 * Фазы 3–4: role повторного подключения вытесняет старый сокет (takeover)
 * симметрично для agent и client — busy больше нет, одна активная пара.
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

  /** Принимает WebSocket-upgrade от агента или клиента */
  async fetch(req: Request): Promise<Response> {
    const upgrade = req.headers.get("Upgrade");
    if (!upgrade || upgrade.toLowerCase() !== "websocket") {
      return new Response("websocket upgrade required\n", { status: 426 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    if (!client || !server) {
      return new Response("websocket pair failed\n", { status: 500 });
    }
    // hibernation API: сокет переживает выгрузку DO из памяти
    this.state.acceptWebSocket(server);
    // tunnel id — из заголовка Worker'а; нужен для HMAC-проверки при hello
    const tid = req.headers.get("x-tunnel-id") ?? undefined;
    try {
      server.serializeAttachment({ tid } satisfies SockState);
    } catch {
      /* сокет уже закрыт */
    }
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
      await this.handleHello(ws, st, message);
      return;
    }

    // авторизован: текст = служебные кадры
    if (typeof message === "string") {
      let obj: unknown;
      try {
        obj = JSON.parse(message);
      } catch {
        closeSock(ws, 4400, "invalid control frame");
        return;
      }
      if ((obj as { ping?: unknown }).ping === true) {
        send(ws, { v: 1, pong: true });
        return;
      }
      closeSock(ws, 4400, "unexpected control frame");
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
    this.onLeave(ws);
  }

  webSocketError(ws: WebSocket): void {
    this.onLeave(ws);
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
      closeSock(ws, 4400, "missing tunnel id", { v: 1, ok: false, error: "protocol" });
      return;
    }

    let msg: { role?: unknown; token?: unknown };
    try {
      msg = JSON.parse(raw);
    } catch {
      closeSock(ws, 4400, "bad hello");
      return;
    }

    const role = msg.role;
    if (role !== "agent" && role !== "client") {
      closeSock(ws, 4400, "bad role", { v: 1, ok: false, error: "bad role" });
      return;
    }

    // Фаза 2: токен туннеля = HMAC-SHA256(мастер, tid), сверяем в постоянное время
    const want = await expectedToken(this.env.AUTH_TOKEN, tid);
    if (!tokenValid(msg.token, want)) {
      closeSock(ws, 4401, "bad token", { v: 1, ok: false, error: "bad token" });
      return;
    }

    // Takeover: повторное подключение того же role вытесняет старый сокет
    // (реконнект агента/bridge, зомби-соединения). Симметрично для обоих.
    for (const s of this.state.getWebSockets()) {
      if (s === ws) continue;
      const o = this.st(s);
      if (o && o.authed && !o.closing && o.role === role) this.kick(s);
    }

    this.setSt(ws, { ...st, authed: true, role });
    send(ws, { v: 1, ok: true });
    this.evaluatePairing();
  }

  /** Если в DO есть авторизованные agent и client — объявляем сессию */
  private evaluatePairing(): void {
    let agent: WebSocket | undefined;
    let client: WebSocket | undefined;

    for (const s of this.state.getWebSockets()) {
      const st = this.st(s);
      if (!st || !st.authed || st.closing) continue;
      if (st.role === "agent" && !st.paired) agent = s;
      if (st.role === "client" && !st.paired) client = s;
    }
    if (!agent || !client) return;

    const ast = this.st(agent)!;
    const cst = this.st(client)!;
    this.setSt(agent, { ...ast, paired: true });
    this.setSt(client, { ...cst, paired: true });
    send(agent, { v: 1, event: "paired" });
    send(client, { v: 1, event: "paired" });
  }

  private peerOf(ws: WebSocket, st: SockState): WebSocket | undefined {
    const want: Role = st.role === "agent" ? "client" : "agent";
    for (const s of this.state.getWebSockets()) {
      if (s === ws) continue;
      const o = this.st(s);
      if (o && o.authed && !o.closing && o.role === want && o.paired) return s;
    }
    return undefined;
  }

  /**
   * Сокет ушёл: сообщаем пиру peer_closed, сбрасываем paired.
   * Затем evaluatePairing — если пир уже заменён новым сокетом
   * (takeover-гонка: kick завершается ПОСЛЕ hello нового клиента),
   * новая пара успевает склеиться.
   */
  private onLeave(ws: WebSocket): void {
    const st = this.st(ws);
    if (st && st.authed) {
      const want: Role = st.role === "agent" ? "client" : "agent";
      if (st.paired) {
        for (const s of this.state.getWebSockets()) {
          if (s === ws) continue;
          const o = this.st(s);
          if (!o || !o.authed || o.closing || o.role !== want) continue;
          send(s, { v: 1, event: "peer_closed" });
          this.setSt(s, { ...o, paired: false });
        }
      }
      this.setSt(ws, { ...st, paired: false });
    }
    this.evaluatePairing();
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
