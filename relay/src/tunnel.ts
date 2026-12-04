import type { Env } from "./env";
import { tokenValid } from "./auth";

type Role = "agent" | "client";

/** Состояние одного WebSocket, хранится в attachment (переживает hibernation) */
interface SockState {
  authed: boolean;
  role?: Role;
  paired?: boolean;
  /** сокет закрывается (kick/replaced) — не участвовать в pairing/forwarding */
  closing?: boolean;
}

/**
 * Протокол (текстовые кадры = JSON, бинарные = данные SSH):
 *   C→S  {"v":1,"role":"agent"|"client","token":"..."}   — hello
 *   S→C  {"v":1,"ok":true} | {"v":1,"ok":false,"error":"..."}
 *   S→C  {"v":1,"event":"paired"}                         — оба авторизованы, сессия готова
 *   S→C  {"v":1,"event":"peer_closed"}                    — противоположный конец отключился
 *   C→S  {"v":1,"ping":true}  →  S→C {"v":1,"pong":true}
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
      this.handleHello(ws, message);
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

  private handleHello(ws: WebSocket, raw: string): void {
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
    if (!tokenValid(msg.token, this.env.AUTH_TOKEN)) {
      closeSock(ws, 4401, "bad token", { v: 1, ok: false, error: "bad token" });
      return;
    }

    const others = this.state
      .getWebSockets()
      .filter((s) => s !== ws)
      .map((s) => ({ s, st: this.st(s) }))
      .filter((x): x is { s: WebSocket; st: SockState } => !!x.st && x.st.authed === true);

    if (role === "client") {
      // активная сессия занята — второй ssh не пускаем
      if (others.some((x) => x.st.role === "client" && x.st.paired && !x.st.closing)) {
        closeSock(ws, 4409, "busy", { v: 1, ok: false, error: "busy" });
        return;
      }
      // недавний (не paired) клиент-призрак — заменяем
      for (const x of others) {
        if (x.st.role === "client") this.kick(x.s);
      }
    } else {
      // повторное подключение агента (реконнект) — старый сокет вытесняется
      for (const x of others) {
        if (x.st.role === "agent") this.kick(x.s);
      }
    }

    this.setSt(ws, { authed: true, role });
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

  /** Сокет ушёл: если сессия была активна — сообщаем пиру и сбрасываем paired */
  private onLeave(ws: WebSocket): void {
    const st = this.st(ws);
    if (!st || !st.authed || !st.paired) return;

    const want: Role = st.role === "agent" ? "client" : "agent";
    for (const s of this.state.getWebSockets()) {
      if (s === ws) continue;
      const o = this.st(s);
      if (!o || !o.authed || o.role !== want) continue;
      send(s, { v: 1, event: "peer_closed" });
      this.setSt(s, { ...o, paired: false });
    }
    this.setSt(ws, { ...st, paired: false });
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
