// bridge — запускается на машине, с которой подключаются по ssh, фазы 3–4.
//
// Слушает локальный TCP (по умолчанию 127.0.0.1:2222). Держит ОДНО
// постоянное WS-подключение к релей и yamux-клиент поверх него: каждое
// входящее TCP-соединение открывает yamux-поток (мультиплексирование).
//
// При обрыве WS — переподключение с backoff+джиттером; слушатель при этом
// остаётся открытым, новые подключения ждут готовности туннеля (-wait).
package main

import (
	"flag"
	"io"
	"log"
	"net"
	"os"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/hashicorp/yamux"

	"sshbridge/internal/protocol"
	"sshbridge/internal/reconnect"
	"sshbridge/internal/relayclient"
	"sshbridge/internal/wstransport"
)

func envOr(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

// sessionHub — текущая yamux-сессия, которой делятся обработчики TCP.
type sessionHub struct {
	mu  sync.Mutex
	mux *yamux.Session
}

func (h *sessionHub) set(m *yamux.Session) {
	h.mu.Lock()
	h.mux = m
	h.mu.Unlock()
}

// get возвращает живую сессию (nil, если туннель вниз).
func (h *sessionHub) get() *yamux.Session {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.mux != nil && !h.mux.IsClosed() {
		return h.mux
	}
	return nil
}

func main() {
	relay := flag.String("relay", envOr("RELAY_URL", "http://127.0.0.1:8787"),
		"URL релея (http(s):// или ws(s)://)")
	tunnel := flag.String("tunnel", envOr("TUNNEL_ID", ""), "id туннеля")
	token := flag.String("token", envOr("RELAY_TOKEN", ""), "токен туннеля (готовый)")
	master := flag.String("master", envOr("SSH_BRIDGE_MASTER", ""),
		"мастер-токен: токен туннеля будет выведен из него (HMAC)")
	listen := flag.String("listen", "127.0.0.1:2222", "адрес локального TCP-слушателя")
	wait := flag.Duration("wait", 15*time.Second,
		"сколько ждать готовности туннеля (paired/агент) на подключение")
	flag.Parse()

	if *tunnel == "" {
		log.Fatal("нужен -tunnel (или TUNNEL_ID)")
	}
	tok, err := relayclient.ResolveToken(*token, *master, *tunnel)
	if err != nil {
		log.Fatalf("bridge: %v", err)
	}

	ln, err := net.Listen("tcp", *listen)
	if err != nil {
		log.Fatalf("bridge: listen %s: %v", *listen, err)
	}
	log.Printf("bridge: слушаю %s → relay=%s tunnel=%s", ln.Addr(), *relay, *tunnel)

	hub := &sessionHub{}
	go sessionManager(*relay, *tunnel, tok, *wait, hub)

	for {
		conn, err := ln.Accept()
		if err != nil {
			log.Printf("bridge: accept: %v", err)
			continue
		}
		go handleConn(conn, hub, *wait)
	}
}

// sessionManager — цикл «подключиться → paired → yamux → жить, пока жива».
func sessionManager(relay, tunnel, token string, wait time.Duration, hub *sessionHub) {
	for attempt := 0; ; attempt++ {
		mux, err := establish(relay, tunnel, token, wait)
		if err != nil {
			log.Printf("bridge: туннель не готов: %v", err)
			d := reconnect.Delay(attempt)
			log.Printf("bridge: повтор через %s", d)
			time.Sleep(d)
			continue
		}
		attempt = 0
		hub.set(mux)
		log.Printf("bridge: туннель готов (yamux)")

		// Живём, пока сессия жива (обрыв WS роняет yamux).
		for !mux.IsClosed() {
			time.Sleep(250 * time.Millisecond)
		}
		hub.set(nil)
		mux.Close()
		log.Printf("bridge: туннель оборван, переподключаюсь")
	}
}

// establish — handshake с релей, ожидание paired (с таймаутом), yamux-клиент.
func establish(relay, tunnel, token string, wait time.Duration) (*yamux.Session, error) {
	c, err := relayclient.Dial(relay, tunnel, token, protocol.RoleClient)
	if err != nil {
		return nil, err
	}

	// Таймаут ожидания пары: если агент офлайн — рвём WS и ретраим с backoff.
	var paired = make(chan struct{})
	timer := time.AfterFunc(wait, func() {
		select {
		case <-paired:
		default:
			c.Close(protocol.CloseNotPaired, "timeout: agent offline")
		}
	})
	defer timer.Stop()

	for {
		mt, data, err := c.Read()
		if err != nil {
			c.Close(protocol.CloseNormal, "establish failed")
			return nil, err
		}
		if mt != websocket.MessageText {
			c.Close(protocol.CloseProtocolError, "expected text")
			return nil, &protoErr{"текстовый кадр ожидается до paired"}
		}
		ctrl, perr := protocol.ParseControl(data)
		if perr != nil {
			c.Close(protocol.CloseProtocolError, "bad control")
			return nil, perr
		}
		if ctrl.IsEvent("paired") {
			close(paired)
			break
		}
		// peer_closed до paired — агент переподключается, ждём дальше
	}

	transport := wstransport.New(c)
	mux, err := yamux.Client(transport, wstransport.YamuxConfig())
	if err != nil {
		c.Close(protocol.CloseNormal, "mux init failed")
		return nil, err
	}
	return mux, nil
}

// handleConn — одно локальное TCP-соединение = один yamux-поток.
func handleConn(local net.Conn, hub *sessionHub, wait time.Duration) {
	defer local.Close()
	remote := local.RemoteAddr()

	// Ждём готовности туннеля (первая установка или реконнект).
	deadline := time.Now().Add(wait)
	var mux *yamux.Session
	for {
		if m := hub.get(); m != nil {
			mux = m
			break
		}
		if time.Now().After(deadline) {
			log.Printf("bridge: %s: туннель офлайн (агент не подключился)", remote)
			return
		}
		time.Sleep(100 * time.Millisecond)
	}

	stream, err := mux.Open()
	if err != nil {
		log.Printf("bridge: %s: открытие потока: %v", remote, err)
		return
	}
	defer stream.Close()
	log.Printf("bridge: сессия с %s открыта", remote)
	defer log.Printf("bridge: сессия с %s закрыта", remote)

	done := make(chan struct{}, 2)
	go func() {
		io.Copy(stream, local)
		done <- struct{}{}
	}()
	go func() {
		io.Copy(local, stream)
		done <- struct{}{}
	}()
	<-done
}

// protoErr — нарушение протокола релея.
type protoErr struct{ msg string }

func (e *protoErr) Error() string { return "protocol: " + e.msg }
