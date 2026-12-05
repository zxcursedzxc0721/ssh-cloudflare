package relayclient

import "testing"

func TestResolveURL(t *testing.T) {
	tests := []struct {
		name    string
		relay   string
		tunnel  string
		want    string
		wantErr bool
	}{
		{name: "https", relay: "https://relay.example", tunnel: "myhome01", want: "wss://relay.example/t/myhome01"},
		{name: "http with slash", relay: "http://127.0.0.1:8787/", tunnel: "office-pc", want: "ws://127.0.0.1:8787/t/office-pc"},
		{name: "ws passthrough", relay: " ws://localhost:8787 ", tunnel: "my_home-1", want: "ws://localhost:8787/t/my_home-1"},
		{name: "empty relay", relay: "", tunnel: "myhome01", wantErr: true},
		{name: "bad scheme", relay: "ftp://relay", tunnel: "myhome01", wantErr: true},
		{name: "empty tunnel", relay: "https://relay.example", tunnel: "", wantErr: true},
		{name: "short tunnel", relay: "https://relay.example", tunnel: "short", wantErr: true},
		{name: "bad tunnel char", relay: "https://relay.example", tunnel: "myhome 01", wantErr: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := ResolveURL(tt.relay, tt.tunnel)
			if tt.wantErr {
				if err == nil {
					t.Fatalf("ResolveURL() = %q, want error", got)
				}
				return
			}
			if err != nil {
				t.Fatalf("ResolveURL() error = %v", err)
			}
			if got != tt.want {
				t.Fatalf("ResolveURL() = %q, want %q", got, tt.want)
			}
		})
	}
}

func TestValidTunnelID(t *testing.T) {
	for _, id := range []string{"myhome01", "office-pc", "A_b-1234", "a2345678"} {
		if !ValidTunnelID(id) {
			t.Errorf("ValidTunnelID(%q) = false, want true", id)
		}
	}
	for _, id := range []string{"", "short", "with space", "bad/slash", "a2345678901234567890123456789012345678901234567890123456789012345"} {
		if ValidTunnelID(id) {
			t.Errorf("ValidTunnelID(%q) = true, want false", id)
		}
	}
}

func TestDeriveToken(t *testing.T) {
	got := DeriveToken("master", "myhome01")
	const want = "a90a47708fcc04611b7307ccadce72f2fdde984e70739b47c7b9ed1a4acd5344"
	if got != want {
		t.Fatalf("DeriveToken() = %q, want %q", got, want)
	}
	if DeriveToken("master", "other001") == got {
		t.Fatal("DeriveToken must depend on tunnel id")
	}
}

func TestResolveToken(t *testing.T) {
	owner, err := ResolveToken("ready-token", "", "myhome01")
	if err != nil || owner != "ready-token" {
		t.Fatalf("ResolveToken(token) = %q, %v", owner, err)
	}
	owner, err = ResolveToken("", "master", "myhome01")
	if err != nil || owner != DeriveToken("master", "myhome01") {
		t.Fatalf("ResolveToken(master) = %q, %v", owner, err)
	}
	if _, err := ResolveToken("", "", "myhome01"); err == nil {
		t.Fatal("ResolveToken() without token/master must fail")
	}
}
