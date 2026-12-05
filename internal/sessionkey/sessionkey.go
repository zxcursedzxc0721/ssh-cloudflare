// Package sessionkey — временный ключ, который агент регистрирует на релее.
//
// Сессионный ключ живёт только пока запущен агент. Relay хранит его хеш и
// удаляет регистрацию при отключении агента или по TTL без heartbeat.
//
// Ключ можно:
//   - сгенерировать автоматически ("auto"),
//   - спросить у пользователя ("ask"),
//   - задать своим значением (минимум 12 символов),
//   - отключить ("off") для старого legacy-режима.
package sessionkey

import (
	"bufio"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"strings"
)

const minLen = 12

// Generate возвращает криптостойкий ключ (128 бит, URL-safe base64).
func Generate() (string, error) {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		return "", fmt.Errorf("session key: %w", err)
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

// Resolve разбирает значение флага -session-key.
// allowAuto разрешает "auto" (для агента); "ask" доступен всегда.
// Пустая строка возвращает "", nil — вызывающий код решает, включать ли
// legacy-режим.
func Resolve(value string, allowAuto bool) (string, error) {
	v := strings.TrimSpace(value)
	switch v {
	case "":
		return "", nil
	case "off":
		return "", nil
	case "auto":
		if !allowAuto {
			return "", errors.New("session key: 'auto' доступен только агенту")
		}
		return Generate()
	case "ask":
		return ask()
	default:
		if len(v) < minLen {
			return "", fmt.Errorf("session key: минимум %d символов", minLen)
		}
		return v, nil
	}
}

func ask() (string, error) {
	fmt.Fprint(os.Stderr, "Введите сессионный ключ (Enter — сгенерировать): ")
	line, err := bufio.NewReader(os.Stdin).ReadString('\n')
	if err != nil && strings.TrimSpace(line) == "" {
		return "", fmt.Errorf("session key: %w", err)
	}
	v := strings.TrimSpace(line)
	if v == "" {
		return Generate()
	}
	if len(v) < minLen {
		return "", fmt.Errorf("session key: минимум %d символов", minLen)
	}
	return v, nil
}

// DeriveToken — HMAC-SHA256(session key, "session:"+tunnel_id) в hex.
// Relay не знает сам ключ: он хранит SHA-256 от этого токена.
func DeriveToken(key, tunnel string) string {
	mac := hmac.New(sha256.New, []byte(key))
	mac.Write([]byte("session:" + tunnel))
	return hex.EncodeToString(mac.Sum(nil))
}
