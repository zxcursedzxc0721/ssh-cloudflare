// agent — запускается на домашнем ПК (без белого IP).
//
// Держит постоянное WebSocket-подключение к релей, по событию "paired"
// дозванивается до локального sshd и двунаправленно копирует байты
// между TCP-сессией и WebSocket. Сессия закрывается либо по peer_closed,
// либо когда sshd оборвёт соединение — тогда агент закрывает WS,
// чтобы релей сообщил об этом bridge'у.
package main

import (
	"flag"
	"log"
	"net"
	"os"
	"sync"
	"time"

	"github.com/coder/websocket"

	"sshbridge/internal/protocol"
	"sshbridge/internal/relayclient"
)

func envOr(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

// session — одна активная TCP-сессия с sshd.
type session struct {
	tcp  net.Conn
	done chan struct{}
	once sync.Once
}

// teardown снимает сессию (идемпотентно): закрывает TCP и done-канал.
func (s *session) teardown() {
	s.once.Do(func() {
		close(s.done)
		s.tcp.Close()
	})
}

func main() {
	relay := flag.String("relay", envOr("RELAY_URL", "http://127.0.0.1:8787"),
		"URL релея (http(s):// или ws(s)://)")
	tunnel := flag.String("tunnel", envOr("TUNNEL_ID", ""), "id туннеля")
	token := flag.String("token", envOr("RELAY_TOKEN", ""), "токен авторизации")
	target := flag.String("target", envOr("SSHD_TARGET", "127.0.0.1:22"),
		"адрес sshd, куда дозваниваться")
	flag.Parse()

	if *tunnel == "" || *token == "" {
		log.Fatal("нужны -tunnel и -token (или переменные TUNNEL_ID / RELAY_TOKEN)")
	}

	log.Printf("agent: relay=%s tunnel=%s target=%s", *relay, *tunnel, *target)

	backoff := time.Second
	for {
		start := time.Now()
		served, err := runOnce(*relay, *tunnel, *token, *target)
		if err != nil {
			log.Printf("agent: %v", err)
		}

		// Быстрый переподключ после отработанной сессии, экспоненциальный
		// backoff — после ошибок (реконнект-логика, фаза 4 упрощённо).
		var wait time.Duration
		if served || time.Since(start) > 30*time.Second {
			wait = 500 * time.Millisecond
			backoff = time.Second
		} else {
			wait = backoff
			if backoff < 30*time.Second {
				backoff *= 2
			}
		}
		log.Printf("agent: переподключение через %s", wait)
		time.Sleep(wait)
	}
}

// runOnce — одно WS-подключение к релей. Возвращает served=true,
// если за время подключения была успешная сессия (paired).
func runOnce(relay, tunnel, token, target string) (bool, error) {
	c, err := relayclient.Dial(relay, tunnel, token, protocol.RoleAgent)
	if err != nil {
		return false, err
	}
	defer c.Close(protocol.CloseNormal, "agent stopping")

	var (
		mu      sync.Mutex
		sess    *session
		served  bool
		setSess = func(s *session) {
			mu.Lock()
			sess = s
			mu.Unlock()
		}
		getSess = func() *session {
			mu.Lock()
			defer mu.Unlock()
			return sess
		}
	)
	// Снимаем активную сессию при выходе.
	defer func() {
		if s := getSess(); s != nil {
			s.teardown()
		}
	}()

	for {
		mt, data, err := c.Read()
		if err != nil {
			code, isClose := relayclient.CloseCode(err)
			if isClose {
				return served, &closeErr{code: code, err: err}
			}
			return served, err
		}

		if mt == websocket.MessageText {
			ctrl, perr := protocol.ParseControl(data)
			if perr != nil {
				return served, perr
			}
			switch {
			case ctrl.IsEvent("paired"):
				// Сессия начинается: дозваниваемся до sshd.
				if old := getSess(); old != nil {
					old.teardown()
				}
				conn, derr := net.DialTimeout("tcp", target, 5*time.Second)
				if derr != nil {
					// Не смогли достучаться до sshd — закрываем WS,
					// чтобы релей передал peer_closed bridge'у.
					return served, derr
				}
				s := &session{tcp: conn, done: make(chan struct{})}
				setSess(s)
				served = true
				log.Printf("agent: сессия открыта → %s", target)
				go copyTCPtoWS(s, c)

			case ctrl.IsEvent("peer_closed"):
				if s := getSess(); s != nil {
					log.Printf("agent: сессия закрыта (peer closed)")
					s.teardown()
					setSess(nil)
				}

			case ctrl.Pong:
				// heartbeat-ответ (фаза 4) — пока игнорируем
			}
			continue
		}

		// Бинарный кадр — данные SSH, пишем в tcp-сессию.
		s := getSess()
		if s == nil {
			return served, &protoErr{"бинарный кадр без активной сессии"}
		}
		if _, werr := s.tcp.Write(data); werr != nil {
			// sshd оборвал соединение: снимаем сессию и закрываем WS,
			// чтобы bridge получил peer_closed и закрыл локальный TCP.
			s.teardown()
			setSess(nil)
			return served, werr
		}
	}
}

// copyTCPtoWS читает из TCP-сессии и шлёт бинарные кадры в релей.
func copyTCPtoWS(s *session, c *relayclient.Client) {
	buf := make([]byte, 32*1024)
	for {
		n, err := s.tcp.Read(buf)
		if n > 0 {
			if werr := c.WriteData(buf[:n]); werr != nil {
				// WS не пишется — соединение с релеем мертво.
				s.teardown()
				c.Close(protocol.CloseNormal, "ws write failed")
				return
			}
		}
		if err != nil {
			select {
			case <-s.done:
				// Сессию сняли извне (peer_closed) — выходим молча,
				// WS остаётся открытым для следующей сессии.
				return
			default:
			}
			// sshd оборвал — сообщаем пиру через закрытие WS.
			s.teardown()
			c.Close(protocol.CloseNormal, "target closed")
			return
		}
	}
}

// closeErr — ошибка закрытия WebSocket с кодом (для логов).
type closeErr struct {
	code int
	err  error
}

func (e *closeErr) Error() string {
	return "ws closed: " + e.err.Error()
}
func (e *closeErr) Unwrap() error { return e.err }

// protoErr — нарушение протокола релея.
type protoErr struct{ msg string }

func (e *protoErr) Error() string { return "protocol: " + e.msg }
