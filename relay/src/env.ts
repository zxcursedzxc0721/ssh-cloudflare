export interface Env {
  /** Привязка Durable Object: один инстанс Tunnel на tunnel_id */
  TUNNEL: DurableObjectNamespace;
  /** Общий секрет авторизации (hex), задаётся как Worker secret */
  AUTH_TOKEN?: string;
}
