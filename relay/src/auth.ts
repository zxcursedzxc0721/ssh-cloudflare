/**
 * Проверка токена в постоянное время (защита от timing-атак).
 * provided и expected сравниваются побайтово, длина тоже входит в проверку.
 */
export function tokenValid(provided: unknown, expected: string): boolean {
  if (typeof provided !== "string" || provided.length === 0) return false;
  if (expected.length === 0) return false;

  const a = new TextEncoder().encode(provided);
  const b = new TextEncoder().encode(expected);

  // XOR всех байт + длины: результат 0 только при полном совпадении
  let diff = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

/**
 * Токен владельца туннеля = HMAC-SHA256(мастер-токен, tunnel_id) в hex.
 * Релей знает только мастер-токен (Worker secret) и выводит ожидаемый токен
 * для любого туннеля без хранилища. Агент вычисляет то же самое локально.
 *
 * Если мастер-токен не задан, возвращается пустая строка. Вызывающий код
 * обязан трактовать это как ошибку конфигурации (fail closed), а не как
 * «любой токен подходит».
 */
export async function expectedToken(master: string | undefined, tunnelId: string): Promise<string> {
  if (!master || !tunnelId) return "";

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(master),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(tunnelId),
  );
  return bytesToHex(new Uint8Array(mac));
}

/** SHA-256 в hex — используется для хранения только хеша сессионного ключа. */
export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return bytesToHex(new Uint8Array(digest));
}
