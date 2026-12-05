package sessionkey

import "testing"

func TestResolve(t *testing.T) {
	if got, err := Resolve("off", true); err != nil || got != "" {
		t.Fatalf("Resolve(off) = %q, %v", got, err)
	}
	if got, err := Resolve("", true); err != nil || got != "" {
		t.Fatalf("Resolve(empty) = %q, %v", got, err)
	}
	if got, err := Resolve("short", true); err == nil || got != "" {
		t.Fatalf("Resolve(short) = %q, %v, want error", got, err)
	}
	if got, err := Resolve("auto", false); err == nil || got != "" {
		t.Fatalf("Resolve(auto, false) = %q, %v, want error", got, err)
	}
	key, err := Resolve("auto", true)
	if err != nil {
		t.Fatalf("Resolve(auto) error = %v", err)
	}
	if len(key) < minLen {
		t.Fatalf("generated key %q is too short", key)
	}
	if got, err := Resolve("my-custom-key", true); err != nil || got != "my-custom-key" {
		t.Fatalf("Resolve(custom) = %q, %v", got, err)
	}
}

func TestGenerateUnique(t *testing.T) {
	a, err := Generate()
	if err != nil {
		t.Fatal(err)
	}
	b, err := Generate()
	if err != nil {
		t.Fatal(err)
	}
	if a == b {
		t.Fatal("Generate() returned the same key twice")
	}
}

func TestDeriveToken(t *testing.T) {
	got := DeriveToken("secret-key-123", "myhome01")
	const want = "f0957771a33faf28221ba7bd4a8cfe4887047eeb67122ff10eaace147df56323"
	if got != want {
		t.Fatalf("DeriveToken() = %q, want %q", got, want)
	}
	if DeriveToken("secret-key-123", "other001") == got {
		t.Fatal("DeriveToken must depend on tunnel id")
	}
}
