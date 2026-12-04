// agent — запускается на домашнем ПК (без белого IP), фазы 3–4.
//
// Держит постоянное WebSocket-подключение к релей; после события "paired"
// поднимает yamux-сервер поверх WS. Каждый входящий yamux-поток — отдельная
// SSH-сессия: агент дозванивается до локального sshd и копирует байты.
// Несколько параллельных ssh/scp идут через одно WS-соединение.
//
// При обрыве WS (дренаж CF, сеть) — переподключение с backoff+джиттером;
// новое подключение вытесняет старый сокет на релей (takeover).
package main

import (
	"flag"
	"io"
	"log"
	"net"
	"os"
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

func main() {
	relay := flag.String("relay", envOr("RELAY_URL", "http://127.0.0.1:8787"),
		"URL релея (http(s):// или ws(s)://)")
	tunnel := flag.String("tunnel", envOr("TUNNEL_ID", ""), "id туннеля")
	token := flag.String("token", envOr("RELAY_TOKEN", ""), "токен туннеля (готовый)")
	master := flag.String("master", envOr("SSH_BRIDGE_MASTER", ""),
		"мастер-токен: токен туннеля будет выведен из него (HMAC)")
	target := flag.String("target", envOr("SSHD_TARGET", "127.0.0.1:22"),
		"адрес sshd, куда дозваниваться")
	flag.Parse()

	if *tunnel == "" {
		log.Fatal("нужен -tunnel (или TUNNEL_ID)")
	}
	tok, err := relayclient.ResolveToken(*token, *master, *tunnel)
	if err != nil {
		log.Fatalf("agent: %v", err)
	}

	log.Printf("agent: relay=%s tunnel=%s target=%s", *relay, *tunnel, *target)

	for attempt := 0; ; attempt++ {
		start := time.Now()
		served, err := runOnce(*relay, *tunnel, tok, *target)
		if err != nil {
			log.Printf("agent: %v", err)
		}
		// После отработанной сессии — почти сразу; иначе экспоненциальный backoff.
		if served || time.Since(start) > 30*time.Second {
			attempt = 0
		}
		d := reconnect.Delay(attempt)
		log.Printf("agent: переподключение через %s", d)
		time.Sleep(d)
	}
}

// runOnce — одно WS-подключение: handshake → wait paired → yamux-сервер,
// пока сессия жива. served=true, если пара была достигнута.
func runOnce(relay, tunnel, token, target string) (bool, error) {
	c, err := relayclient.Dial(relay, tunnel, token, protocol.RoleAgent)
	if err != nil {
		return false, err
	}
	defer c.Close(protocol.CloseNormal, "agent: reconnecting")

	// Ждём пару: первый bridge может подключиться в любой момент — без таймаута.
	for {
		mt, data, err := c.Read()
		if err != nil {
			return false, err
		}
		if mt != websocket.MessageText {
			return false, &protoErr{"текстовый кадр ожидается до paired"}
		}
		ctrl, perr := protocol.ParseControl(data)
		if perr != nil {
			return false, perr
		}
		if ctrl.IsEvent("paired") {
			break
		}
		// peer_closed до paired — просто ждём следующего события
	}

	transport := wstransport.New(c)
	mux, err := yamux.Server(transport, wstransport.YamuxConfig())
	if err != nil {
		return true, err
	}
	defer mux.Close()

	log.Printf("agent: туннель готов, жду SSH-потоков (yamux)")

	// Приём потоков: каждый поток = одна SSH-сессия до sshd.
	acceptDone := make(chan error, 1)
	go func() {
		for {
			stream, err := mux.Accept()
			if err != nil {
				acceptDone <- err
				return
			}
			go handleStream(stream, target)
		}
	}()

	err = <-acceptDone
	return true, err
}

// handleStream — одна SSH-сессия: дозвон до sshd + двунаправленное копирование.
func handleStream(stream net.Conn, target string) {
	defer stream.Close()

	conn, err := net.DialTimeout("tcp", target, 5*time.Second)
	if err != nil {
		// sshd недоступен — просто закрываем поток, bridge покажет EOF своему ssh
		log.Printf("agent: sshd %s недоступен: %v", target, err)
		return
	}
	defer conn.Close()
	log.Printf("agent: SSH-сессия открыта → %s", target)
	defer log.Printf("agent: SSH-сессия закрыта (%s)", target)

	done := make(chan struct{}, 2)
	go func() {
		io.Copy(conn, stream)
		done <- struct{}{}
	}()
	go func() {
		io.Copy(stream, conn)
		done <- struct{}{}
	}()
	<-done // одна сторона оборвалась — defer закроет обе
}

// protoErr — нарушение протокола релея.
type protoErr struct{ msg string }

func (e *protoErr) Error() string { return "protocol: " + e.msg }
