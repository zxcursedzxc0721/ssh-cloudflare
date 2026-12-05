export { Tunnel } from "./tunnel";
import type { Env } from "./env";

/**
 * ssh-bridge relay — точка входа.
 *
 * Маршрутизация:
 *   GET /            — health/инфо
 *   WS   /t/<id>     — WebSocket-туннель; id (8..64 символа [A-Za-z0-9_-])
 *                     определяет Durable Object Tunnel (idFromName → глобально
 *                     один и тот же инстанс, независимо от colo).
 *                     DO получает id через заголовок x-tunnel-id (нужен
 *                     для вывода HMAC-токена туннеля при hello).
 */
const TUNNEL_PATH = /^\/t\/([A-Za-z0-9_-]{8,64})$/;

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);

    if (url.pathname === "/" || url.pathname === "/health") {
      if (!env.AUTH_TOKEN) {
        return new Response("ssh-bridge relay: AUTH_TOKEN is not configured\n", {
          status: 503,
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }
      return new Response("ssh-bridge relay ok\n", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }

    const m = url.pathname.match(TUNNEL_PATH);
    if (!m) {
      return new Response("connect via websocket to /t/<tunnel_id>\n", { status: 404 });
    }

    const upgrade = req.headers.get("Upgrade");
    if (!upgrade || upgrade.toLowerCase() !== "websocket") {
      return new Response("websocket upgrade required\n", { status: 426 });
    }

    const tunnelId = m[1]!;
    const stub = env.TUNNEL.get(env.TUNNEL.idFromName(tunnelId));

    // DO не знает собственное имя — пробрасываем id заголовком.
    const headers = new Headers(req.headers);
    headers.set("x-tunnel-id", tunnelId);
    return stub.fetch(new Request(req, { headers }));
  },
} satisfies ExportedHandler<Env>;
