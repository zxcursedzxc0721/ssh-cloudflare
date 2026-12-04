// Package relayclient — WebSocket-клиент релея: Dial (handshake hello→ok),
// безопасная запись (coder/websocket разрешает одного писателя) и чтение.
package relayclient

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"

	"sshbridge/internal/protocol"
)

// Client — открытое соединение с релеем после успешного handshake.
type Client struct {
	conn *websocket.Conn
	mu   sync.Mutex
}

// ResolveURL превращает базовый URL релея в URL туннеля.
// http:// → ws://, https:// → wss://; к пути добавляется /t/<tunnel>.
func ResolveURL(relayURL, tunnel string) (string, error) {
	u := strings.TrimRight(strings.TrimSpace(relayURL), "/")
	switch {
	case strings.HasPrefix(u, "http://"):
		u = "ws://" + strings.TrimPrefix(u, "http://")
	case strings.HasPrefix(u, "https://"):
		u = "wss://" + strings.TrimPrefix(u, "https://")
	case strings.HasPrefix(u, "ws://"), strings.HasPrefix(u, "wss://"):
	case u == "":
		return "", fmt.Errorf("relay URL is empty")
	default:
		return "", fmt.Errorf("relay URL must be http(s):// or ws(s)://, got %q", relayURL)
	}
	if tunnel == "" {
		return "", fmt.Errorf("tunnel id is empty")
	}
	return u + "/t/" + tunnel, nil
}

// Dial подключается к релею и проходит handshake: hello → ожидает {"ok":true}.
// При отклонении (bad token/busy) возвращает ошибку с причиной от релея.
func Dial(relayURL, tunnel, token string, role protocol.Role) (*Client, error) {
	if token == "" {
		return nil, fmt.Errorf("relay token is empty")
	}
	url, err := ResolveURL(relayURL, tunnel)
	if err != nil {
		return nil, err
	}

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	conn, _, err := websocket.Dial(ctx, url, nil)
	if err != nil {
		return nil, fmt.Errorf("ws dial %s: %w", url, err)
	}

	hello, err := json.Marshal(protocol.Hello{V: protocol.Version, Role: role, Token: token})
	if err != nil {
		conn.Close(protocol.CloseProtocolError, "marshal hello")
		return nil, err
	}

	c := &Client{conn: conn}
	if err := c.write(ctx, websocket.MessageText, hello); err != nil {
		conn.Close(protocol.CloseProtocolError, "hello write failed")
		return nil, fmt.Errorf("hello write: %w", err)
	}

	mt, data, err := conn.Read(ctx)
	if err != nil {
		return nil, fmt.Errorf("hello read: %w", err)
	}
	if mt != websocket.MessageText {
		conn.Close(protocol.CloseProtocolError, "expected text handshake reply")
		return nil, fmt.Errorf("handshake: expected text frame, got type %d", mt)
	}
	ctrl, err := protocol.ParseControl(data)
	if err != nil {
		conn.Close(protocol.CloseProtocolError, "bad handshake reply")
		return nil, fmt.Errorf("handshake: unparseable reply: %w", err)
	}
	if ctrl.OK == nil || !*ctrl.OK {
		reason := ctrl.Error
		if reason == "" {
			reason = "rejected"
		}
		conn.Close(protocol.CloseBadToken, "rejected")
		return nil, fmt.Errorf("relay rejected hello: %s", reason)
	}
	return c, nil
}

func (c *Client) write(ctx context.Context, mt websocket.MessageType, data []byte) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.conn.Write(ctx, mt, data)
}

// WriteJSON отправляет служебный текстовый кадр.
func (c *Client) WriteJSON(v any) error {
	data, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return c.write(context.Background(), websocket.MessageText, data)
}

// WriteData отправляет бинарный кадр (байты SSH-трафика).
func (c *Client) WriteData(data []byte) error {
	return c.write(context.Background(), websocket.MessageBinary, data)
}

// Read читает следующий кадр от релея.
// При закрытии соединения возвращает *websocket.CloseError (см. CloseCode).
func (c *Client) Read() (websocket.MessageType, []byte, error) {
	return c.conn.Read(context.Background())
}

// Close закрывает соединение (безопасно при повторном вызове).
func (c *Client) Close(code int, reason string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	_ = c.conn.Close(websocket.StatusCode(code), reason)
}

// CloseCode извлекает код закрытия из ошибки чтения, если это было закрытие.
func CloseCode(err error) (int, bool) {
	var ce *websocket.CloseError
	if errors.As(err, &ce) {
		return int(ce.Code), true
	}
	return 0, false
}

// DeriveToken — фаза 2: токен туннеля = HMAC-SHA256(мастер, tunnel_id) в hex.
// Тот же вывод делает релей (relay/src/auth.ts → expectedToken).
func DeriveToken(master, tunnel string) string {
	mac := hmac.New(sha256.New, []byte(master))
	mac.Write([]byte(tunnel))
	return hex.EncodeToString(mac.Sum(nil))
}

// ResolveToken выбирает токен: -master (выводит per-tunnel) либо -token as-is.
func ResolveToken(token, master, tunnel string) (string, error) {
	if master != "" {
		if tunnel == "" {
			return "", errors.New("для -master нужен -tunnel")
		}
		return DeriveToken(master, tunnel), nil
	}
	if token != "" {
		return token, nil
	}
	return "", errors.New("нужен -token (готовый токен туннеля) или -master (мастер-токен)")
}
