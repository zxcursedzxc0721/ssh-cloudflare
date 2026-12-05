// tokentool — выводит токен туннеля из мастер-токена (фаза 2).
//
//	go run ./cmd/tokentool -master <AUTH_TOKEN> -tunnel myhome1
//
// Тот же HMAC-SHA256 считает релей при проверке hello.
package main

import (
	"flag"
	"fmt"
	"os"

	"github.com/zxcursedzxc0721/ssh-cloudflare/internal/relayclient"
)

func main() {
	master := flag.String("master", os.Getenv("SSH_BRIDGE_MASTER"), "мастер-токен (AUTH_TOKEN релея)")
	tunnel := flag.String("tunnel", os.Getenv("TUNNEL_ID"), "id туннеля")
	flag.Parse()

	if *master == "" || *tunnel == "" {
		fmt.Fprintln(os.Stderr, "нужны -master и -tunnel")
		os.Exit(1)
	}
	fmt.Println(relayclient.DeriveToken(*master, *tunnel))
}
