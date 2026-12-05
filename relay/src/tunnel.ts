import type { Env } from "./env";
import { expectedToken, sha256Hex, tokenValid } from "./auth";

type Role = "agent" | "client";

/** Сколько живёт регистрация сессионного ключа без heartbeat агента. */
const SESSION_TTL_MS = 90_000;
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
  /** Для session-режима: хеш сессионного токена и эпоха регистрации агента. */
  sessionHash?: string;
  agentEpoch?: string;
  /** Дедлайн hello для неавторизованного сокета. */
  helloDeadline?: number;
}

interface SessionRecord {
  mode: "session" | "legacy";
  /** SHA-256(seссионный токен), только для mode=session. */
  hash?: string;
  /** Уникальная эпоха текущего агента: старая сессия не удалит новую. */
  epoch: string;
  /** Для mode=session; для legacy не используется. */
  expiresAt?: number;
}

/**
 * Протокол (текстовые кадры = JSON, бинарные = данные SSH):
 *   C→S  {"v":1,"role":"agent","token":"...","session":"..."} — hello агента
 *        token   = HMAC-SHA256(owner secret, tunnel_id) — подтверждение владельца
 *        session = HMAC-SHA256(session key, "session:" + tunnel_id)
 *   C→S  {"v":1,"role":"client","session":"..."}              — hello клиента
 *        либо {"v":1,"role":"client","token":"..."} для legacy-режима
 *   S→C  {"v":1,"ok":true} | {"v":1,"ok":false,"error":"..."}
 *   S→C  {"v":1,"event":"paired"}                              — пара готова
 *   S→C  {"v":1,"event":"peer_closed"}                         — пир отключился
 *   C→S  {"v":1,"ping":true}  →  S→C {"v":1,"pong":true}
 *
 * Агент при старте регистрирует сессионный ключ; relay хранит только его хеш
 * и время жизни. Когда агент отключается, регистрация удаляется, и старый
 * ключ перестаёт работать. Legacy-режим (только token) сохранён для
 * совместимости со старыми сборками.
 *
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

  /** Принимает WebSocket-upgrade от агента или клиента */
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
    // tunnel id — из заголовка Worker'а; нужен для HMAC-проверки при hello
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
        if (st.role === "agent" && st.sessionHash) {
          await this.refreshSession(st);
        }
        send(ws, { v: 1, pong: true });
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

  /** Alarm: чистит зависшие hello и просроченные сессионные ключи. */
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

    const rec = await this.getSession();
    if (rec?.mode === "session" && rec.expiresAt !== undefined && rec.expiresAt <= now) {
      await this.state.storage.delete("session");
      // Агент не прислал heartbeat — считаем сессию мёртвой. Клиенты получат
      // понятную ошибку и будут ретраить, а не зависнут в ожидании пары.
      for (const s of this.state.getWebSockets()) {
        const st = this.st(s);
        if (st) this.setSt(s, { ...st, closing: true });
        closeSock(s, 4402, "session expired");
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

  private async getSession(): Promise<SessionRecord | undefined> {
    return await this.state.storage.get<SessionRecord>("session");
  }

  private async handleHello(ws: WebSocket, st: SockState | undefined, raw: string): Promise<void> {
    const tid = st?.tid;
    if (!tid) {
      closeSock(ws, 4400, "missing tunnel id", { v: 1, ok: false, error: "protocol" });
      return;
    }

    let msg: { role?: unknown; token?: unknown; session?: unknown };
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

    // Без мастер-секрета релей не должен принимать вообще ничего: иначе
    // пустой AUTH_TOKEN означал бы «подходит любой токен».
    if (!this.env.AUTH_TOKEN) {
      closeSock(ws, 1011, "relay is not configured", {
        v: 1,
        ok: false,
        error: "relay not configured",
      });
      return;
    }

    const rec = await this.getSession();
    const session = msg.session;

    if (role === "agent") {
      // Агент всегда подтверждает владение туннелем owner-токеном. Это не
      // даёт постороннему зарегистрировать свой session key на чужом id.
      const wantOwner = await expectedToken(this.env.AUTH_TOKEN, tid);
      if (!tokenValid(msg.token, wantOwner)) {
        closeSock(ws, 4401, "bad owner token", { v: 1, ok: false, error: "bad token" });
        return;
      }

      const epoch = crypto.randomUUID();

      if (typeof session === "string" && session.length > 0) {
        if (session.length < 32 || session.length > 512) {
          closeSock(ws, 4400, "bad session token", { v: 1, ok: false, error: "bad session" });
          return;
        }
        const hash = await sha256Hex(session);
        await this.state.storage.put("session", {
          mode: "session",
          hash,
          epoch,
          expiresAt: Date.now() + SESSION_TTL_MS,
        } satisfies SessionRecord);

        // Новая сессия агента делает старые пары недействительными: ключ мог
        // измениться, поэтому клиентов нужно переподключить.
        for (const s of this.state.getWebSockets()) {
          if (s === ws) continue;
          const o = this.st(s);
          if (!o || !o.authed || o.closing) continue;
          if (o.role === "agent" || o.role === "client") this.kick(s);
        }

        this.setSt(ws, {
          tid,
          authed: true,
          role,
          agentEpoch: epoch,
          sessionHash: hash,
        });
      } else {
        // Legacy-режим: агент без сессионного ключа. Оставляем совместимость,
        // но новый код по умолчанию так не запускается.
        await this.state.storage.put("session", {
          mode: "legacy",
          epoch,
        } satisfies SessionRecord);

        for (const s of this.state.getWebSockets()) {
          if (s === ws) continue;
          const o = this.st(s);
          if (!o || !o.authed || o.closing) continue;
          if (o.role === "agent") this.kick(s);
          // Клиент, авторизованный сессионным ключом, не должен пережить
          // переключение туннеля в legacy-режим.
          if (o.role === "client" && o.sessionHash) this.kick(s);
        }

        this.setSt(ws, { tid, authed: true, role, agentEpoch: epoch });
      }

      send(ws, { v: 1, ok: true });
      await this.scheduleAlarm();
      this.evaluatePairing();
      return;
    }

    // ---- client ----
    if (rec?.mode === "session") {
      if (rec.expiresAt !== undefined && rec.expiresAt <= Date.now()) {
        await this.state.storage.delete("session");
        closeSock(ws, 4402, "session expired", { v: 1, ok: false, error: "agent offline" });
        await this.scheduleAlarm();
        return;
      }
      if (typeof session !== "string" || session.length === 0) {
        closeSock(ws, 4401, "session key required", {
          v: 1,
          ok: false,
          error: "session key required",
        });
        return;
      }
      const hash = await sha256Hex(session);
      if (!tokenValid(hash, rec.hash ?? "")) {
        closeSock(ws, 4401, "bad session key", { v: 1, ok: false, error: "bad session key" });
        return;
      }

      for (const s of this.state.getWebSockets()) {
        if (s === ws) continue;
        const o = this.st(s);
        if (o && o.authed && !o.closing && o.role === role) this.kick(s);
      }

      this.setSt(ws, { tid, authed: true, role, sessionHash: hash });
      send(ws, { v: 1, ok: true });
      this.evaluatePairing();
      return;
    }

    // Клиент прислал session key, но агент ещё не зарегистрировал сессию
    // (или работает в legacy-режиме). Owner-токен здесь не подходит: в
    // session-режиме у клиента его нет. Отвечаем «агент офлайн», чтобы bridge
    // повторил попытку, а не показывал неверный ключ.
    if (typeof session === "string" && session.length > 0) {
      const reason = rec?.mode === "legacy" ? "agent is in legacy mode" : "agent offline";
      closeSock(ws, 4402, reason, { v: 1, ok: false, error: "agent offline" });
      return;
    }

    // Legacy (в том числе клиент, подключившийся раньше агента). Сессионного
    // ключа ещё нет, поэтому проверяем owner-токен как раньше. Если позже
    // агент зарегистрирует session-режим, этот клиент будет вытеснен.
    const wantOwner = await expectedToken(this.env.AUTH_TOKEN, tid);
    if (!tokenValid(msg.token, wantOwner)) {
      closeSock(ws, 4401, "bad owner token", { v: 1, ok: false, error: "bad token" });
      return;
    }

    for (const s of this.state.getWebSockets()) {
      if (s === ws) continue;
      const o = this.st(s);
      if (o && o.authed && !o.closing && o.role === role) this.kick(s);
    }

    this.setSt(ws, { tid, authed: true, role });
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
   * Сокет ушёл: сообщаем пиру peer_closed, сбрасываем paired, чистим
   * сессионную регистрацию (только если это всё ещё «своя» эпоха агента).
   */
  private async onLeave(ws: WebSocket): Promise<void> {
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
      this.setSt(ws, { ...st, paired: false, closing: true });

      if (st.role === "agent" && st.agentEpoch) {
        const rec = await this.getSession();
        // Старый агент мог быть вытеснен новым с другим ключом. Не удаляем
        // чужую (новую) регистрацию.
        if (rec && rec.epoch === st.agentEpoch) {
          await this.state.storage.delete("session");
          await this.scheduleAlarm();
        }
      }
    }
    this.evaluatePairing();
  }

  private async refreshSession(st: SockState): Promise<void> {
    if (!st.sessionHash) return;
    const rec = await this.getSession();
    if (!rec || rec.mode !== "session" || rec.hash !== st.sessionHash) return;
    rec.expiresAt = Date.now() + SESSION_TTL_MS;
    await this.state.storage.put("session", rec);
    await this.scheduleAlarm();
  }

  /** Ставит alarm на ближайший дедлайн: hello или истечение session. */
  private async scheduleAlarm(): Promise<void> {
    let next = Infinity;
    const now = Date.now();

    for (const s of this.state.getWebSockets()) {
      const st = this.st(s);
      if (!st || st.authed || st.closing) continue;
      if (st.helloDeadline !== undefined) next = Math.min(next, st.helloDeadline);
    }

    const rec = await this.getSession();
    if (rec?.mode === "session" && rec.expiresAt !== undefined) {
      next = Math.min(next, rec.expiresAt);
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
