// Package wstransport — адаптер «WS-клиент релея → io.ReadWriteCloser» для yamux.
//
// Одно WS-соединение между agent и bridge становится байтовым потоком,
// поверх которого yamux мультиплексирует несколько SSH-сессий (фаза 3).
// Служебные текстовые кадры релея обрабатываются здесь: peer_closed
// превращается в ошибку чтения, от которой падает yamux-сессия.
package wstransport

import (
	"errors"
	"fmt"
	"io"
	"time"

	"github.com/coder/websocket"
	"github.com/hashicorp/yamux"

	"github.com/zxcursedzxc0721/ssh-cloudflare/internal/protocol"
	"github.com/zxcursedzxc0721/ssh-cloudflare/internal/relayclient"
)

// ErrPeerClosed — релей сообщил, что противоположный конец отключился.
var ErrPeerClosed = errors.New("peer closed")

// Conn — транспорт для yamux поверх WS-соединения с релеем.
type Conn struct {
	c   *relayclient.Client
	buf []byte // остаток текущего бинарного сообщения
}

// New оборачивает клиент релея в io.ReadWriteCloser для yamux.
func New(c *relayclient.Client) *Conn {
	return &Conn{c: c}
}

// Read отдаёт байты из бинарных кадров релея; текстовые кадры — служебные.
func (t *Conn) Read(p []byte) (int, error) {
	for len(t.buf) == 0 {
		mt, data, err := t.c.Read()
		if err != nil {
			return 0, err
		}
		if mt == websocket.MessageBinary {
			t.buf = data
			break
		}
		ctrl, cerr := protocol.ParseControl(data)
		if cerr != nil {
			return 0, fmt.Errorf("wstransport: bad control frame: %w", cerr)
		}
		switch {
		case ctrl.IsEvent("peer_closed"):
			return 0, ErrPeerClosed
		case ctrl.Pong, ctrl.Ping:
			// heartbeat-кадры — игнорируем (yamux держит лiveness сам)
		default:
			return 0, fmt.Errorf("wstransport: unexpected control %q", ctrl.Event)
		}
	}
	n := copy(p, t.buf)
	t.buf = t.buf[n:]
	return n, nil
}

// Write отправляет байты бинарным кадром.
func (t *Conn) Write(p []byte) (int, error) {
	if err := t.c.WriteData(p); err != nil {
		return 0, err
	}
	return len(p), nil
}

// Close закрывает WS-соединение (yamux вызывает его при остановке сессии).
func (t *Conn) Close() error {
	t.c.Close(protocol.CloseNormal, "transport closed")
	return nil
}

// YamuxConfig — общий конфиг yamux для agent и bridge (фаза 4):
// keepalive 15s быстро детектит оборванный туннель, логи yamux глушим.
func YamuxConfig() *yamux.Config {
	cfg := yamux.DefaultConfig()
	cfg.EnableKeepAlive = true
	cfg.KeepAliveInterval = 15 * time.Second
	cfg.ConnectionWriteTimeout = 10 * time.Second
	cfg.StreamOpenTimeout = 10 * time.Second
	cfg.LogOutput = io.Discard
	return cfg
}
