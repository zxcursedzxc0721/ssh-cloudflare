# Security

## Reporting a vulnerability

Please do not open a public issue for security problems. Contact the maintainer
privately (for example, through the GitHub profile linked from the repository)
with a description, reproduction steps, and affected version.

## Secret model

- `AUTH_TOKEN` is the long-lived owner secret. It is stored as a Cloudflare
  Worker secret and is needed only by the relay and by `agent`.
- The relay derives an owner token per tunnel:
  `HMAC-SHA256(AUTH_TOKEN, tunnel_id)`. A leaked per-tunnel token does not reveal
  the owner secret or tokens of other tunnels.
- The new agent mode creates a temporary session key. `bridge` receives only
  this key; it never needs the owner secret.
- The relay stores `SHA-256(session_token)`, not the session key itself, and
  deletes the record when the agent disconnects or stops sending heartbeats
  (TTL 90 seconds, heartbeat every 20 seconds).
- Without `AUTH_TOKEN` the relay fails closed: `/health` returns 503 and
  WebSocket hello is closed with code 1011.

## Recommendations

- Run `bridge` on `127.0.0.1`, not on `0.0.0.0`.
- Prefer SSH key authentication and disable password authentication on the
  target machine.
- Keep `relay/.dev.vars`, `config.env`, and shell history containing secrets
  out of version control.
- Rotate `AUTH_TOKEN` if it may have leaked. Existing session keys stop working
  when the relay is redeployed with a new owner secret.
