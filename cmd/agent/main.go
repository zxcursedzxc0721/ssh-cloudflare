// agent — запускается на домашнем ПК (без белого IP), фазы 3–4.
//
// Держит постоянное WebSocket-подключение к релей; после события "paired"
// поднимает yamux-сервер поверх WS. Каждый входящий yamux-поток — отдельная
// SSH-сессия: агент дозванивается до локального sshd и копирует байты.
// Несколько параллельных ssh/scp идут через одно WS-соединение.
//
// При старте агент либо генерирует временный session key (по умолчанию),
// либо берёт его из -session-key / SESSION_KEY. Ключ регистрируется на релее
// и живёт только пока агент подключён; bridge использует тот же ключ.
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

	"github.com/zxcursedzxc0721/ssh-cloudflare/internal/protocol"
	"github.com/zxcursedzxc0721/ssh-cloudflare/internal/reconnect"
	"github.com/zxcursedzxc0721/ssh-cloudflare/internal/relayclient"
	"github.com/zxcursedzxc0721/ssh-cloudflare/internal/sessionkey"
	"github.com/zxcursedzxc0721/ssh-cloudflare/internal/wstransport"
)

func envOr(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

const relayPingInterval = 20 * time.Second

func main() {
	relay := flag.String("relay", envOr("RELAY_URL", "http://127.0.0.1:8787"),
		"URL релея (http(s):// или ws(s)://)")
	tunnel := flag.String("tunnel", envOr("TUNNEL_ID", ""), "id туннеля")
	token := flag.String("token", envOr("RELAY_TOKEN", ""), "owner-токен туннеля (готовый)")
	master := flag.String("master", envOr("SSH_BRIDGE_MASTER", ""),
		"owner-секрет: owner-токен будет выведен из него (HMAC)")
	sessionKeyFlag := flag.String("session-key", envOr("SESSION_KEY", "auto"),
		"временный ключ: auto | ask | off | значение (мин. 12 символов)")
	target := flag.String("target", envOr("SSHD_TARGET", "127.0.0.1:22"),
		"адрес sshd, куда дозваниваться")
	flag.Parse()

	if *tunnel == "" {
		log.Fatal("нужен -tunnel (или TUNNEL_ID)")
	}
	if !relayclient.ValidTunnelID(*tunnel) {
		log.Fatal("tunnel id: нужно 8..64 символа [A-Za-z0-9_-]")
	}

	ownerTok, err := relayclient.ResolveToken(*token, *master, *tunnel)
	if err != nil {
		log.Fatalf("agent: %v", err)
	}

	sessionKey, err := sessionkey.Resolve(*sessionKeyFlag, true)
	if err != nil {
		log.Fatalf("agent: %v", err)
	}
	sessionTok := ""
	if sessionKey != "" {
		sessionTok = sessionkey.DeriveToken(sessionKey, *tunnel)
		log.Printf("agent: session key: %s", sessionKey)
		log.Printf("agent: на клиенте: -tunnel %s -session-key %s", *tunnel, sessionKey)
	} else {
		log.Printf("agent: session key выключен, работаю в legacy-режиме")
	}

	log.Printf("agent: relay=%s tunnel=%s target=%s", *relay, *tunnel, *target)

	for attempt := 0; ; attempt++ {
		start := time.Now()
		served, err := runOnce(*relay, *tunnel, ownerTok, sessionTok, *target)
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
func runOnce(relay, tunnel, ownerToken, sessionToken, target string) (bool, error) {
	c, err := relayclient.Dial(relay, tunnel, ownerToken, sessionToken, protocol.RoleAgent)
	if err != nil {
		return false, err
	}
	defer c.Close(protocol.CloseNormal, "agent: reconnecting")

	// Продлеваем TTL сессионной регистрации на релее. Пинги идут и до paired,
	// и во время yamux-сессии; wstransport/цикл ожидания игнорируют pong.
	if sessionToken != "" {
		stop := make(chan struct{})
		defer close(stop)
		go relayPingLoop(c, stop)
	}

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

func relayPingLoop(c *relayclient.Client, stop <-chan struct{}) {
	t := time.NewTicker(relayPingInterval)
	defer t.Stop()
	for {
		select {
		case <-stop:
			return
		case <-t.C:
			if err := c.WriteJSON(protocol.Control{V: protocol.Version, Ping: true}); err != nil {
				return
			}
		}
	}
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

	// Half-close: когда один поток данных закончился, сообщаем об этом
	// противоположной стороне (FIN/CloseWrite), но продолжаем читать ответ.
	// Иначе SSH может потерять хвост вывода после EOF клиента.
	done := make(chan error, 2)
	go copyHalf(conn, stream, func() { closeWrite(conn) }, done)
	go copyHalf(stream, conn, func() { closeWrite(stream) }, done)

	first := <-done
	if first != nil {
		// Ошибка, а не чистый EOF: будим вторую копию, иначе можно зависнуть.
		_ = stream.Close()
		_ = conn.Close()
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
	// yamux.Stream: Close отправляет FIN, но чтение из потока остаётся
	// доступным до FIN от противоположной стороны (half-close semantics).
	_ = c.Close()
}

// protoErr — нарушение протокола релея.
type protoErr struct{ msg string }

func (e *protoErr) Error() string { return "protocol: " + e.msg }
