# Security

## Reporting a vulnerability

Please do not open a public issue for security problems. Contact the maintainer
privately (for example, through the GitHub profile linked from the repository)
with a description, reproduction steps, and affected version.

## Secret model

- There is exactly one secret: `-key`, 64 hex characters (32 random bytes).
  The same key is configured on `server` and `client`.
- `tunnel_id` is derived from the key:
  `hex(SHA-256("ssh-bridge:tunnel:v2:" + key))[:32]`. The relay checks that the
  key in `hello` produces the `tunnel_id` from the WebSocket URL.
- The relay does not store keys or sessions. It receives the key in the `hello`
  frame over WSS (TLS) and uses it only to verify the tunnel id while the
  connection is open.
- Because the key is the only credential, anyone who knows it can connect to
  that tunnel as `server` or `client`. Treat it like an SSH private key.
- The relay is intentionally open: anyone can create their own tunnel with
  their own key. Per-tunnel socket/frame limits and a hello timeout reduce
  accidental overload; they are not a substitute for a private relay if you
  need to restrict who can use it.
- If a key leaks, generate a new one. The old tunnel id stops being used and
  the old key cannot reach the new tunnel.

## Recommendations

- Run `client` on `127.0.0.1`, not on `0.0.0.0`.
- Prefer SSH key authentication and disable password authentication on the
  target machine.
- Keep keys out of shell history and process lists where possible: use the
  `SSH_BRIDGE_KEY` environment variable or `termux/config.env` with mode 600.
- Do not commit `config.env`, `.dev.vars`, or command lines containing `-key`.
- Use a trusted relay (your own Cloudflare Worker). The relay terminates TLS
  and can see the key in the hello frame.
