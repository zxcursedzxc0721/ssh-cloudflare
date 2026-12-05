// client — запускается на машине, с которой подключаются по ssh.
//
// Слушает локальный TCP (по умолчанию 127.0.0.1:2222). Держит ОДНО
// постоянное WS-подключение к релею и yamux-клиент поверх него: каждое
// входящее TCP-соединение открывает yamux-поток (мультиплексирование).
//
// Один ключ (-key, 64 hex) задаёт и tunnel_id, и секрет. Тот же ключ
// указывается на сервере. При обрыве WS — переподключение с backoff+джиттером;
// слушатель остаётся открытым, новые подключения ждут готовности туннеля (-wait).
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

	"github.com/zxcursedzxc0721/ssh-cloudflare/internal/protocol"
	"github.com/zxcursedzxc0721/ssh-cloudflare/internal/reconnect"
	"github.com/zxcursedzxc0721/ssh-cloudflare/internal/relayclient"
	"github.com/zxcursedzxc0721/ssh-cloudflare/internal/tunnelkey"
	"github.com/zxcursedzxc0721/ssh-cloudflare/internal/wstransport"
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
	keyFlag := flag.String("key", envOr("SSH_BRIDGE_KEY", ""),
		"общий ключ, 64 hex-символа (тот же на сервере)")
	listen := flag.String("listen", envOr("LISTEN_ADDR", "127.0.0.1:2222"),
		"адрес локального TCP-слушателя")
	wait := flag.Duration("wait", 15*time.Second,
		"сколько ждать готовности туннеля (paired/сервер) на подключение")
	flag.Parse()

	key, err := tunnelkey.Normalize(*keyFlag)
	if err != nil {
		log.Fatalf("client: %v", err)
	}
	tunnel, err := tunnelkey.TunnelID(key)
	if err != nil {
		log.Fatalf("client: %v", err)
	}
	if *wait <= 0 {
		log.Fatal("client: -wait должен быть больше нуля")
	}

	ln, err := net.Listen("tcp", *listen)
	if err != nil {
		log.Fatalf("client: listen %s: %v", *listen, err)
	}
	log.Printf("client: слушаю %s → relay=%s tunnel=%s", ln.Addr(), *relay, tunnel)

	hub := &sessionHub{}
	go sessionManager(*relay, tunnel, key, *wait, hub)

	for {
		conn, err := ln.Accept()
		if err != nil {
			log.Printf("client: accept: %v", err)
			continue
		}
		go handleConn(conn, hub, *wait)
	}
}

// sessionManager — цикл «подключиться → paired → yamux → жить, пока жива».
func sessionManager(relay, tunnel, key string, wait time.Duration, hub *sessionHub) {
	for attempt := 0; ; attempt++ {
		mux, err := establish(relay, tunnel, key, wait)
		if err != nil {
			log.Printf("client: туннель не готов: %v", err)
			d := reconnect.Delay(attempt)
			log.Printf("client: повтор через %s", d)
			time.Sleep(d)
			continue
		}
		attempt = 0
		hub.set(mux)
		log.Printf("client: туннель готов (yamux)")

		// Живём, пока сессия жива (обрыв WS роняет yamux).
		t := time.NewTicker(250 * time.Millisecond)
		for !mux.IsClosed() {
			<-t.C
		}
		t.Stop()
		hub.set(nil)
		mux.Close()
		log.Printf("client: туннель оборван, переподключаюсь")
	}
}

// establish — handshake с релей, ожидание paired (с таймаутом), yamux-клиент.
func establish(relay, tunnel, key string, wait time.Duration) (*yamux.Session, error) {
	c, err := relayclient.Dial(relay, tunnel, key, protocol.RoleClient)
	if err != nil {
		return nil, err
	}

	// Таймаут ожидания пары: если сервер офлайн — рвём WS и ретраим с backoff.
	var paired = make(chan struct{})
	timer := time.AfterFunc(wait, func() {
		select {
		case <-paired:
		default:
			c.Close(protocol.CloseNotPaired, "timeout: server offline")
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
		// peer_closed до paired — сервер переподключается, ждём дальше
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
			log.Printf("client: %s: туннель офлайн (сервер не подключился)", remote)
			return
		}
		time.Sleep(100 * time.Millisecond)
	}

	stream, err := mux.Open()
	if err != nil {
		log.Printf("client: %s: открытие потока: %v", remote, err)
		return
	}
	defer stream.Close()
	log.Printf("client: сессия с %s открыта", remote)
	defer log.Printf("client: сессия с %s закрыта", remote)

	done := make(chan error, 2)
	go copyHalf(stream, local, func() { closeWrite(stream) }, done)
	go copyHalf(local, stream, func() { closeWrite(local) }, done)

	first := <-done
	if first != nil {
		_ = local.Close()
		_ = stream.Close()
	}
	<-done
}

func copyHalf(dst io.Writer, src io.Reader, halfClose func(), done chan<- error) {
	_, err := io.Copy(dst, src)
	halfClose()
	done <- err
}

type closeWriter interface {
	CloseWrite() error
}

func closeWrite(c net.Conn) {
	if cw, ok := c.(closeWriter); ok {
		_ = cw.CloseWrite()
		return
	}
	_ = c.Close()
}

// protoErr — нарушение протокола релея.
type protoErr struct{ msg string }

func (e *protoErr) Error() string { return "protocol: " + e.msg }
