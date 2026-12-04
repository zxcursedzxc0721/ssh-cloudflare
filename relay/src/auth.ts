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
