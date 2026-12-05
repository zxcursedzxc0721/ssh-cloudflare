/**
 * Единственный ключ ssh-bridge: 64 hex-символа (32 байта).
 *
 * Из ключа выводится tunnel_id — первые 32 hex-символа SHA-256 от
 * "ssh-bridge:tunnel:v2:" + key. Тот же алгоритм в Go (internal/tunnelkey)
 * и Python (python/ssh_bridge.py). Релей не хранит ключи: он получает ключ
 * в hello по WSS и проверяет, что он соответствует tunnel_id из URL.
 */
export const KEY_RE = /^[0-9a-fA-F]{64}$/;

const DOMAIN = "ssh-bridge:tunnel:v2:";

export function normalizeKey(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const key = value.trim().toLowerCase();
  return KEY_RE.test(key) ? key : undefined;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

/** tunnel_id = первые 16 байт SHA-256(domain + key), hex. */
export async function tunnelIdForKey(key: string): Promise<string> {
  const data = new TextEncoder().encode(DOMAIN + key.toLowerCase());
  const digest = await crypto.subtle.digest("SHA-256", data);
  return bytesToHex(new Uint8Array(digest)).slice(0, 32);
}
