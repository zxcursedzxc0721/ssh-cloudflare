/**
 * Интеграционный тест релея: два WS-клиента (agent + client) против wrangler dev
 * или прода (RELAY_URL). Запуск: npm test / RELAY_URL=... node test/relay-test.mjs
 *
 * Фаза 2: токен = HMAC-SHA256(мастер, tunnel_id) — мастер берётся из .dev.vars.
 * Проверяет: health, hello/авторизацию (в т.ч. неверный токен), pairing,
 * форвард бинарных кадров в обе стороны, ping/pong, takeover вторым клиентом,
 * takeover переподключением агента, переиспользование туннеля.
 */
import { readFileSync } from "node:fs";
import { createHmac } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const PORT = process.env.RELAY_PORT || "8787";
const HTTP_BASE = process.env.RELAY_URL || `http://127.0.0.1:${PORT}`;
const WS_BASE = HTTP_BASE.replace(/^http/, "ws");
const TUNNEL = "testtunnel1";

const here = dirname(fileURLToPath(import.meta.url));
const devVars = readFileSync(join(here, "..", ".dev.vars"), "utf8");
const MASTER = /AUTH_TOKEN=(\S+)/.exec(devVars)?.[1];
assert.ok(MASTER, "AUTH_TOKEN not found in .dev.vars");

// Фаза 2: per-tunnel токен выводится из мастер-токена (как это делает релей)
const TOKEN = createHmac("sha256", MASTER).update(TUNNEL).digest("hex");

class Client {
  constructor(label, url) {
    this.label = label;
    this.url = url;
    this.queue = [];
    this.waiters = [];
    this.closed = false;
    this.closeInfo = null;
  }

  connect() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.url);
      this.ws.binaryType = "arraybuffer";
      this.ws.onopen = () => resolve();
      this.ws.onerror = () => reject(new Error(`${this.label}: ws error`));
      this.ws.onmessage = (ev) => this.#push({ kind: "msg", data: ev.data });
      this.ws.onclose = (ev) => {
        this.closed = true;
        this.closeInfo = { code: ev.code, reason: ev.reason };
        this.#push({ kind: "close", code: ev.code, reason: ev.reason });
      };
    });
  }

  #push(item) {
    const w = this.waiters.shift();
    if (w) w(item);
    else this.queue.push(item);
  }

  #next(timeoutMs = 5000) {
    if (this.queue.length) return Promise.resolve(this.queue.shift());
    return new Promise((resolve, reject) => {
      const t = setTimeout(
        () => reject(new Error(`${this.label}: timeout waiting for event`)),
        timeoutMs,
      );
      this.waiters.push((item) => {
        clearTimeout(t);
        resolve(item);
      });
    });
  }

  async nextJson() {
    const item = await this.#next();
    assert.equal(item.kind, "msg", `${this.label}: expected message, got ${item.kind}`);
    assert.equal(typeof item.data, "string", `${this.label}: expected text frame`);
    return JSON.parse(item.data);
  }

  async nextBinary(timeoutMs = 5000) {
    const item = await this.#next(timeoutMs);
    assert.equal(item.kind, "msg", `${this.label}: expected message, got ${item.kind}`);
    assert.ok(item.data instanceof ArrayBuffer, `${this.label}: expected binary frame`);
    return new TextDecoder().decode(item.data);
  }

  async nextClose(timeoutMs = 5000) {
    const item = await this.#next(timeoutMs);
    assert.equal(item.kind, "close", `${this.label}: expected close, got ${item.kind}`);
    return item;
  }

  hello(role, token = TOKEN) {
    this.ws.send(JSON.stringify({ v: 1, role, token }));
  }

  send(obj) {
    this.ws.send(typeof obj === "string" ? obj : JSON.stringify(obj));
  }

  sendBytes(str) {
    this.ws.send(new TextEncoder().encode(str));
  }

  close() {
    try {
      this.ws.close();
    } catch {
      /* already closed */
    }
  }
}

function tunnelUrl(id = TUNNEL) {
  return `${WS_BASE}/t/${id}`;
}

async function waitHealthy(maxMs = 60000) {
  const deadline = Date.now() + maxMs;
  for (;;) {
    try {
      const res = await fetch(`${HTTP_BASE}/health`);
      if (res.ok) return;
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline) throw new Error("relay did not become healthy");
    await new Promise((r) => setTimeout(r, 300));
  }
}

let passed = 0;
function ok(name) {
  passed++;
  console.log(`  ok - ${name}`);
}

async function main() {
  await waitHealthy();
  ok("health endpoint");

  // 1. бинарник до hello → закрытие 4400
  {
    const c = new Client("early-bin", tunnelUrl());
    await c.connect();
    c.sendBytes("nope");
    const cl = await c.nextClose();
    assert.equal(cl.code, 4400);
    ok("binary before hello rejected (4400)");
  }

  // 2. неверный токен → 4401 + ok:false
  {
    const c = new Client("bad-token", tunnelUrl());
    await c.connect();
    c.hello("agent", "deadbeef");
    const resp = await c.nextJson();
    assert.deepEqual(resp, { v: 1, ok: false, error: "bad token" });
    const cl = await c.nextClose();
    assert.equal(cl.code, 4401);
    ok("bad token rejected (4401)");
  }

  // 3. agent + client → hello ok, paired на обоих
  const agent = new Client("agent", tunnelUrl());
  await agent.connect();
  agent.hello("agent");
  assert.deepEqual(await agent.nextJson(), { v: 1, ok: true });
  ok("agent hello accepted (HMAC token)");

  const client = new Client("client", tunnelUrl());
  await client.connect();
  client.hello("client");
  assert.deepEqual(await client.nextJson(), { v: 1, ok: true });
  assert.deepEqual(await agent.nextJson(), { v: 1, event: "paired" });
  assert.deepEqual(await client.nextJson(), { v: 1, event: "paired" });
  ok("pairing (agent + client) → paired events");

  // 4. форвард бинарных кадров в обе стороны
  client.sendBytes("hello-from-client");
  assert.equal(await agent.nextBinary(), "hello-from-client");
  agent.sendBytes("hello-from-agent");
  assert.equal(await client.nextBinary(), "hello-from-agent");
  ok("binary forwarding both directions");

  // 5. ping/pong
  client.send({ v: 1, ping: true });
  assert.deepEqual(await client.nextJson(), { v: 1, pong: true });
  ok("ping/pong");

  // 6. takeover второго клиента (фаза 3–4: busy → замена)
  const client2 = new Client("client2", tunnelUrl());
  await client2.connect();
  client2.hello("client");
  assert.deepEqual(await client2.nextJson(), { v: 1, ok: true });
  assert.deepEqual(await agent.nextJson(), { v: 1, event: "peer_closed" });
  // onLeave склеивает новую пару: агент получает paired повторно
  assert.deepEqual(await agent.nextJson(), { v: 1, event: "paired" });
  assert.deepEqual(await client2.nextJson(), { v: 1, event: "paired" });
  const oldCl = await client.nextClose();
  assert.equal(oldCl.code, 4410);
  ok("second client takes over (old gets 4410, agent peer_closed + re-pair)");

  // 7. новый клиент работает с агентом
  client2.sendBytes("after-takeover");
  assert.equal(await agent.nextBinary(), "after-takeover");
  ok("session works after client takeover");

  // 8. takeover переподключением агента
  const agent2 = new Client("agent2", tunnelUrl());
  await agent2.connect();
  agent2.hello("agent");
  assert.deepEqual(await agent2.nextJson(), { v: 1, ok: true });
  assert.deepEqual(await client2.nextJson(), { v: 1, event: "peer_closed" });
  assert.deepEqual(await agent2.nextJson(), { v: 1, event: "paired" });
  assert.deepEqual(await client2.nextJson(), { v: 1, event: "paired" });
  const oldAg = await agent.nextClose();
  assert.equal(oldAg.code, 4410);
  ok("agent reconnect takes over (old gets 4410, both re-pair)");

  // 9. переиспользование: данные идут через новую пару
  client2.sendBytes("second-session");
  assert.equal(await agent2.nextBinary(), "second-session");
  ok("tunnel reuse: new pair forwards");

  client2.close();
  agent2.close();

  console.log(`\n${passed} assertions passed`);
}

main().catch((err) => {
  console.error("FAILED:", err);
  process.exit(1);
});
