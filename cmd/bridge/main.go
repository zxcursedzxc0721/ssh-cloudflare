// bridge — запускается на машине, с которой подключаются по ssh.
//
// Слушает локальный TCP (по умолчанию 127.0.0.1:2222). На каждое
// входящее TCP-соединение открывает свой WebSocket к релей (role=client),
// ждёт события "paired" (агент онлайн) и копирует байты в обе стороны.
package main

import (
	"flag"
	"log"
	"net"
	"os"
	"sync/atomic"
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

func main() {
	relay := flag.String("relay", envOr("RELAY_URL", "http://127.0.0.1:8787"),
		"URL релея (http(s):// или ws(s)://)")
	tunnel := flag.String("tunnel", envOr("TUNNEL_ID", ""), "id туннеля")
	token := flag.String("token", envOr("RELAY_TOKEN", ""), "токен авторизации")
	listen := flag.String("listen", "127.0.0.1:2222", "адрес локального TCP-слушателя")
	wait := flag.Duration("wait", 15*time.Second,
		"сколько ждать агента (paired) после подключения клиента")
	flag.Parse()

	if *tunnel == "" || *token == "" {
		log.Fatal("нужны -tunnel и -token (или переменные TUNNEL_ID / RELAY_TOKEN)")
	}

	ln, err := net.Listen("tcp", *listen)
	if err != nil {
		log.Fatalf("bridge: listen %s: %v", *listen, err)
	}
	log.Printf("bridge: слушаю %s → relay=%s tunnel=%s", ln.Addr(), *relay, *tunnel)

	for {
		conn, err := ln.Accept()
		if err != nil {
			log.Printf("bridge: accept: %v", err)
			continue
		}
		go handleConn(conn, *relay, *tunnel, *token, *wait)
	}
}

func handleConn(local net.Conn, relay, tunnel, token string, wait time.Duration) {
	remote := local.RemoteAddr()
	defer local.Close()

	c, err := relayclient.Dial(relay, tunnel, token, protocol.RoleClient)
	if err != nil {
		log.Printf("bridge: %s: подключение к релею: %v", remote, err)
		return
	}
	defer c.Close(protocol.CloseNormal, "bridge: session over")

	// Таймаут ожидания пары: если агент офлайн — рвём WS,
	// локальный TCP закроется, ssh завершится с ошибкой.
	var paired atomic.Bool
	timer := time.AfterFunc(wait, func() {
		if !paired.Load() {
			c.Close(protocol.CloseNotPaired, "timeout: agent offline")
		}
	})
	defer timer.Stop()

	// Фаза ожидания: первый бинарный кадр ожидается только после paired.
	for {
		mt, data, err := c.Read()
		if err != nil {
			logReadErr(remote, err, paired.Load())
			return
		}
		if mt != websocket.MessageText {
			log.Printf("bridge: %s: текстовый кадр до paired?", remote)
			return
		}
		ctrl, perr := protocol.ParseControl(data)
		if perr != nil {
			log.Printf("bridge: %s: плохой служебный кадр: %v", remote, perr)
			return
		}
		if ctrl.IsEvent("paired") {
			paired.Store(true)
			break
		}
		if ctrl.IsEvent("peer_closed") {
			log.Printf("bridge: %s: пир отключился до paired", remote)
			return
		}
	}

	log.Printf("bridge: сессия с %s открыта", remote)

	// TCP → WS
	go func() {
		buf := make([]byte, 32*1024)
		for {
			n, err := local.Read(buf)
			if n > 0 {
				if werr := c.WriteData(buf[:n]); werr != nil {
					return
				}
			}
			if err != nil {
				// Локальный клиент (ssh) закрыл — рвём WS:
				// релей передаст peer_closed агенту.
				c.Close(protocol.CloseNormal, "local client closed")
				return
			}
		}
	}()

	// WS → TCP
	for {
		mt, data, err := c.Read()
		if err != nil {
			// Релей/агент закрыли — локальному ssh покажем EOF.
			local.Close()
			return
		}
		if mt == websocket.MessageText {
			ctrl, perr := protocol.ParseControl(data)
			if perr != nil {
				continue
			}
			if ctrl.IsEvent("peer_closed") {
				log.Printf("bridge: сессия с %s закрыта (peer closed)", remote)
				local.Close()
				return
			}
			continue // pong и прочая служебка
		}
		if _, werr := local.Write(data); werr != nil {
			c.Close(protocol.CloseNormal, "local write failed")
			return
		}
	}
}

func logReadErr(remote net.Addr, err error, wasPaired bool) {
	if code, ok := relayclient.CloseCode(err); ok {
		switch code {
		case protocol.CloseBusy:
			log.Printf("bridge: %s: туннель занят (другая сессия активна)", remote)
			return
		case protocol.CloseNotPaired:
			log.Printf("bridge: %s: агент не подключился (timeout)", remote)
			return
		case protocol.CloseBadToken:
			log.Printf("bridge: %s: релей отклонил токен", remote)
			return
		case protocol.CloseReplaced:
			log.Printf("bridge: %s: соединение вытеснено", remote)
			return
		}
	}
	if !wasPaired {
		log.Printf("bridge: %s: соединение с релеем закрыто до paired: %v", remote, err)
		return
	}
	log.Printf("bridge: %s: соединение с релеем закрыто: %v", remote, err)
}
