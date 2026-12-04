// Package reconnect — backoff с джиттером для переподключений к релей (фаза 4).
package reconnect

import (
	"math/rand/v2"
	"time"
)

// Delay возвращает длительность паузы перед переподключением:
// экспоненциальная база 1s, 2s, 4s … до 30s, с джиттером ±50%.
// attempt считается с 0; при attempt <= 0 — минимальная задержка.
func Delay(attempt int) time.Duration {
	if attempt < 0 {
		attempt = 0
	}
	shift := attempt
	if shift > 5 {
		shift = 5
	}
	base := time.Second << shift // 1s..32s
	if base > 30*time.Second {
		base = 30 * time.Second
	}
	half := base / 2
	if half <= 0 {
		return base
	}
	// half + [0..half] → диапазон [base/2, base], ±50% джиттера
	return half + time.Duration(rand.Int64N(int64(half)+1))
}
