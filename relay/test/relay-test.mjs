/**
 * Интеграционный тест релея: два WS-клиента (agent + client) против wrangler dev.
 * Запуск:  npm test   (relay должен быть поднят: npx wrangler dev)
 *
 * Проверяет: health, hello/авторизацию, pairing, форвард бинарных кадров
 * в обе стороны, ping/pong, busy для второго клиента, отказ по токену,
 * отказ на бинарник до hello, peer_closed, переиспользование туннеля.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const PORT = process.env.RELAY_PORT || "8787";
const HTTP_BASE = process.env.RELAY_URL || `http://127.0.0.1:${PORT}`;
const WS_BASE = HTTP_BASE.replace(/^http/, "ws");
const TUNNEL = "testtunnel1";

const here = dirname(fileURLToPath(import.meta.url));
const devVars = readFileSync(join(here, "..", ".dev.vars"), "utf8");
const TOKEN = /AUTH_TOKEN=(\S+)/.exec(devVars)?.[1];
assert.ok(TOKEN, "AUTH_TOKEN not found in .dev.vars");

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
  ok("agent hello accepted");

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

  // 6. второй клиент во время сессии → busy
  {
    const c2 = new Client("client2", tunnelUrl());
    await c2.connect();
    c2.hello("client");
    const resp = await c2.nextJson();
    assert.deepEqual(resp, { v: 1, ok: false, error: "busy" });
    const cl = await c2.nextClose();
    assert.equal(cl.code, 4409);
    ok("second client rejected while session active (4409)");
  }

  // 7. дисконнект клиента → agent получает peer_closed
  client.close();
  assert.deepEqual(await agent.nextJson(), { v: 1, event: "peer_closed" });
  ok("client disconnect → peer_closed to agent");

  // 8. туннель переиспользуется новым клиентом
  const client2 = new Client("client2b", tunnelUrl());
  await client2.connect();
  client2.hello("client");
  assert.deepEqual(await client2.nextJson(), { v: 1, ok: true });
  assert.deepEqual(await agent.nextJson(), { v: 1, event: "paired" });
  assert.deepEqual(await client2.nextJson(), { v: 1, event: "paired" });
  client2.sendBytes("second-session");
  assert.equal(await agent.nextBinary(), "second-session");
  ok("tunnel reuse: new session pairs and forwards");

  // 9. реконнект агента вытесняет старый сокет
  const agent2 = new Client("agent2", tunnelUrl());
  await agent2.connect();
  agent2.hello("agent");
  assert.deepEqual(await agent2.nextJson(), { v: 1, ok: true });
  // старый agent закрыт (kick), клиент получает peer_closed
  assert.deepEqual(await client2.nextJson(), { v: 1, event: "peer_closed" });
  ok("agent reconnect kicks old socket (takeover)");

  client2.close();
  agent.close();
  agent2.close();

  console.log(`\n${passed} assertions passed`);
}

main().catch((err) => {
  console.error("FAILED:", err);
  process.exit(1);
});
