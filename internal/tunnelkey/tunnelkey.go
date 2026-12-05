// Package tunnelkey — единственный ключ ssh-bridge.
//
// Ключ — 32 случайных байта в hex (64 символа). Он одновременно задаёт
// tunnel_id (первые 16 байт SHA-256 от ключа с доменным префиксом) и является
// секретом, который предъявляют релею и сервер, и клиент. Никаких отдельных
// master/token/session-ключей нет.
package tunnelkey

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"regexp"
	"strings"
)

// HexLen — длина ключа в символах (32 байта).
const HexLen = 64

// Domain — префикс хеша. Меняйте вместе с relay/src/auth.ts и python.
const Domain = "ssh-bridge:tunnel:v2:"

var keyRe = regexp.MustCompile(`^[0-9a-fA-F]{64}$`)

// Normalize проверяет ключ и приводит его к нижнему регистру.
func Normalize(raw string) (string, error) {
	key := strings.TrimSpace(raw)
	if key == "" {
		return "", errors.New("нужен -key (64 hex-символа)")
	}
	if !keyRe.MatchString(key) {
		return "", errors.New("ключ должен состоять ровно из 64 hex-символов")
	}
	return strings.ToLower(key), nil
}

// Generate создаёт новый случайный ключ.
func Generate() (string, error) {
	var b [32]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(b[:]), nil
}

// TunnelID вычисляет tunnel_id по ключу. Результат — 32 hex-символа.
func TunnelID(raw string) (string, error) {
	key, err := Normalize(raw)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256([]byte(Domain + key))
	return hex.EncodeToString(sum[:])[:32], nil
}
