package tunnelkey

import (
	"strings"
	"testing"
)

func TestNormalize(t *testing.T) {
	key := strings.Repeat("AB", 32)
	got, err := Normalize("  " + key + "  ")
	if err != nil {
		t.Fatal(err)
	}
	if got != strings.ToLower(key) {
		t.Fatalf("Normalize = %q", got)
	}

	for _, bad := range []string{"", "short", strings.Repeat("g", 64), strings.Repeat("a", 65)} {
		if _, err := Normalize(bad); err == nil {
			t.Fatalf("Normalize(%q) must fail", bad)
		}
	}
}

func TestGenerate(t *testing.T) {
	a, err := Generate()
	if err != nil {
		t.Fatal(err)
	}
	b, err := Generate()
	if err != nil {
		t.Fatal(err)
	}
	if len(a) != HexLen || len(b) != HexLen {
		t.Fatalf("generated key length = %d/%d", len(a), len(b))
	}
	if a == b {
		t.Fatal("two generated keys must differ")
	}
	if _, err := Normalize(a); err != nil {
		t.Fatal(err)
	}
}

func TestTunnelID(t *testing.T) {
	key := strings.Repeat("00", 32)
	got, err := TunnelID(key)
	if err != nil {
		t.Fatal(err)
	}
	const want = "bcf2837fe65e88f867e96f6f72960a2e"
	if got != want {
		t.Fatalf("TunnelID = %q, want %q", got, want)
	}
	if len(got) != 32 {
		t.Fatalf("tunnel id length = %d", len(got))
	}

	other, err := TunnelID(strings.Repeat("ab", 32))
	if err != nil {
		t.Fatal(err)
	}
	if other == got {
		t.Fatal("different keys must give different tunnel ids")
	}
}
