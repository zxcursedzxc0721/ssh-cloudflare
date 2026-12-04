/**
 * E2E-тест туннеля: подставной sshd (TCP-эхо) ← agent ← relay ← bridge → TCP-клиент.
 *
 * Проверяет: две последовательные сессии через один и тот же туннель,
 * байты проходят в обе стороны, после закрытия клиента туннель переиспользуется.
 *
 * Требования: поднятый релей (npx wrangler dev) и собранные bin/agent.exe, bin/bridge.exe.
 * Запуск: node test/e2e-tunnel.mjs
 */
import { spawn } from "node:child_process";
import { createServer, connect } from "node:net";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const PORT = process.env.RELAY_PORT || "8787";
const RELAY = process.env.RELAY_URL || `http://127.0.0.1:${PORT}`;
const TUNNEL = process.env.TUNNEL_ID || "egotunnel1";
const FAKE_SSHD = 2220;
const BRIDGE_PORT = 2223;

const devVars = readFileSync(join(root, "relay", ".dev.vars"), "utf8");
const MASTER = /AUTH_TOKEN=(\S+)/.exec(devVars)?.[1];
assert.ok(MASTER, "AUTH_TOKEN not found in relay/.dev.vars");
// Фаза 2: per-tunnel токен (HMAC-SHA256(мастер, tunnel_id)) — как считает релей
const TOKEN = createHmac("sha256", MASTER).update(TUNNEL).digest("hex");

const children = [];
function spawnBin(name, args) {
  const p = spawn(join(root, "bin", name), args, { stdio: ["ignore", "inherit", "inherit"] });
  children.push(p);
  p.on("error", (err) => {
    console.error(`spawn ${name}:`, err);
    process.exit(1);
  });
  return p;
}

function cleanup() {
  for (const p of children) {
    try {
      p.kill();
    } catch {
      /* already dead */
    }
  }
}
process.on("exit", cleanup);
process.on("SIGINT", () => process.exit(130));

function waitForHealthy(timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  return (async function attempt() {
    for (;;) {
      try {
        const res = await fetch(`${RELAY}/health`);
        if (res.ok) return;
      } catch {
        /* not up */
      }
      if (Date.now() > deadline) throw new Error("relay not healthy");
      await new Promise((r) => setTimeout(r, 300));
    }
  })();
}

/** Один TCP-сеанс: пишем payload, ждём эхо (проверка в обе стороны), закрываем. */
function echoSession(payload, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const sock = connect(BRIDGE_PORT, "127.0.0.1");
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`echo session timeout for ${payload.slice(0, 20)}...`));
    }, timeoutMs);
    let got = "";
    sock.on("connect", () => sock.write(payload));
    sock.on("data", (d) => {
      got += d.toString();
      if (got.length >= payload.length) {
        clearTimeout(timer);
        assert.equal(got, payload, "echo mismatch");
        sock.end();
        resolve();
      }
    });
    sock.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

/**
 * Сессия с повторами: подключение к порту bridge — это уже «сессия»
 * на его стороне, поэтому вместо отдельного щупа порта просто повторяем
 * реальную попытку (busy/отказ — транзиентные состояния туннеля).
 */
async function echoSessionWithRetry(payload, attempts = 15) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      await echoSession(payload, 8000);
      return;
    } catch (e) {
      lastErr = e;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw lastErr;
}

/**
 * Две ПАРАЛЛЕЛЬНЫЕ сессии через один туннель (yamux, фаза 3):
 * два TCP-клиента одновременно, разные payload'ы — данные не смешиваются.
 */
async function concurrentSessions() {
  const mk = (payload) =>
    new Promise((resolve, reject) => {
      const sock = connect(BRIDGE_PORT, "127.0.0.1");
      let got = "";
      const timer = setTimeout(() => {
        sock.destroy();
        reject(new Error(`concurrent timeout for ${payload.slice(0, 10)}...`));
      }, 10000);
      sock.on("connect", () => sock.write(payload));
      sock.on("data", (d) => {
        got += d.toString();
        if (got.length >= payload.length) {
          clearTimeout(timer);
          assert.equal(got, payload, "concurrent echo mismatch");
          sock.end();
          resolve();
        }
      });
      sock.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
    });

  await Promise.all([
    mk("CONCURRENT-A-" + "a".repeat(5000)),
    mk("CONCURRENT-B-" + "b".repeat(5000)),
  ]);
}

async function main() {
  await waitForHealthy();
  console.log("relay healthy");

  // Подставной sshd: обычное TCP-эхо на 127.0.0.1:2220
  const fakeSshd = createServer((s) => s.pipe(s));
  await new Promise((r) => fakeSshd.listen(FAKE_SSHD, "127.0.0.1", r));

  const common = ["-relay", RELAY, "-tunnel", TUNNEL, "-token", TOKEN];
  spawnBin("agent.exe", [...common, "-target", `127.0.0.1:${FAKE_SSHD}`]);
  spawnBin("bridge.exe", [...common, "-listen", `127.0.0.1:${BRIDGE_PORT}`, "-wait", "20s"]);

  // Сессия 1 (с повторами — bridge только поднялся, возможен busy)
  await echoSessionWithRetry("E2E-PAYLOAD-1");
  console.log("  ok - session 1: bytes echoed through tunnel");

  // Сессия 2 (переиспользование туннеля после закрытия первой)
  await new Promise((r) => setTimeout(r, 500));
  await echoSessionWithRetry("E2E-PAYLOAD-2-longer-payload");
  console.log("  ok - session 2: tunnel reused");

  // Сессия 3: две ПАРАЛЛЕЛЬНЫЕ сессии через одно WS (yamux-мультиплексирование)
  await new Promise((r) => setTimeout(r, 300));
  await concurrentSessions();
  console.log("  ok - concurrent sessions: two parallel streams over one tunnel");

  // Сессия 4: проверка побайтовой точности (несколько чанков подряд)
  await new Promise((r) => setTimeout(r, 300));
  const chunky = "x".repeat(100000); // ~100 КБ за один сеанс
  await echoSessionWithRetry(chunky, 10);
  console.log("  ok - session 4: 100KB payload round-trip");

  console.log("\nE2E PASSED");
  fakeSshd.close();
  process.exit(0);
}

main().catch((err) => {
  console.error("E2E FAILED:", err);
  process.exit(1);
});
