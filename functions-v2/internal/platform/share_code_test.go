package platform

import (
	"encoding/base64"
	"testing"
)

func TestNewShareCodeIsOpaqueAndHashable(t *testing.T) {
	first, err := newShareCode()
	if err != nil {
		t.Fatal(err)
	}
	second, err := newShareCode()
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := base64.RawURLEncoding.DecodeString(first)
	if err != nil {
		t.Fatalf("code is not base64url: %v", err)
	}
	if len(decoded) != 16 || len(first) != 22 {
		t.Fatalf("unexpected code length: encoded=%d decoded=%d", len(first), len(decoded))
	}
	if first == second {
		t.Fatal("independent codes unexpectedly match")
	}
	hash := hashShareCode(first)
	if len(hash) != 64 || hash == first || hash != hashShareCode(first) {
		t.Fatal("code hash is invalid")
	}
}
