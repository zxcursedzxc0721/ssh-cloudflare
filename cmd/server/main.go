// server — запускается на домашнем ПК, к которому подключаются по SSH.
//
// Держит постоянное WebSocket-подключение к релею; после события "paired"
// поднимает yamux-сервер поверх WS. Каждый входящий yamux-поток — отдельная
// SSH-сессия: сервер дозванивается до локального sshd и копирует байты.
// Несколько параллельных ssh/scp идут через одно WS-соединение.
//
// Один ключ (-key, 64 hex) задаёт и tunnel_id, и секрет. Тот же ключ
// передаётся клиенту. При обрыве WS — переподключение с backoff+джиттером;
// новое подключение вытесняет старый сокет на релее (takeover).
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
	"github.com/zxcursedzxc0721/ssh-cloudflare/internal/tunnelkey"
	"github.com/zxcursedzxc0721/ssh-cloudflare/internal/wstransport"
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
	keyFlag := flag.String("key", envOr("SSH_BRIDGE_KEY", ""),
		"общий ключ, 64 hex-символа (тот же на клиенте)")
	target := flag.String("target", envOr("SSHD_TARGET", "127.0.0.1:22"),
		"адрес sshd, куда дозваниваться")
	flag.Parse()

	key, err := tunnelkey.Normalize(*keyFlag)
	if err != nil {
		log.Fatalf("server: %v", err)
	}
	tunnel, err := tunnelkey.TunnelID(key)
	if err != nil {
		log.Fatalf("server: %v", err)
	}

	log.Printf("server: relay=%s tunnel=%s target=%s", *relay, tunnel, *target)
	log.Printf("server: на клиенте: -key <тот же ключ>")

	for attempt := 0; ; attempt++ {
		start := time.Now()
		served, err := runOnce(*relay, tunnel, key, *target)
		if err != nil {
			log.Printf("server: %v", err)
		}
		// После отработанной сессии — почти сразу; иначе экспоненциальный backoff.
		if served || time.Since(start) > 30*time.Second {
			attempt = 0
		}
		d := reconnect.Delay(attempt)
		log.Printf("server: переподключение через %s", d)
		time.Sleep(d)
	}
}

// runOnce — одно WS-подключение: handshake → wait paired → yamux-сервер,
// пока сессия жива. served=true, если пара была достигнута.
func runOnce(relay, tunnel, key, target string) (bool, error) {
	c, err := relayclient.Dial(relay, tunnel, key, protocol.RoleServer)
	if err != nil {
		return false, err
	}
	defer c.Close(protocol.CloseNormal, "server: reconnecting")

	// Ждём пару: первый клиент может подключиться в любой момент — без таймаута.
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

	log.Printf("server: туннель готов, жду SSH-потоков (yamux)")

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
		// sshd недоступен — просто закрываем поток, клиент покажет EOF своему ssh
		log.Printf("server: sshd %s недоступен: %v", target, err)
		return
	}
	defer conn.Close()
	log.Printf("server: SSH-сессия открыта → %s", target)
	defer log.Printf("server: SSH-сессия закрыта (%s)", target)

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
