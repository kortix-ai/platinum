package access

import (
	"testing"
	"time"
)

// golden: the control plane signs the same text (apps/api/src/vol/sharedfsAccess.test.ts).
const (
	goldenSecret = "test-shared-secret-0123456789"
	goldenToken  = "sfa1.eyJoIjoiaG9zdF8xIiwidiI6InZvbF8xIiwibSI6InJ3IiwiaWF0IjoxODAwMDAwMDAwLCJleHAiOjE4MDAwMDA2MDAsIm4iOiIwMDExMjIzM2FhYmJjY2RkIiwiayI6IjMwNDY3NmU5In0.qnCa5grpCan6BM9BWkFJs8CsYNbTw6Yh3O1gaOCz8EU"
)

var goldenClaims = Claims{Host: "host_1", Vol: "vol_1", Mode: RW, Iat: 1800000000, Exp: 1800000600, Nonce: "00112233aabbccdd"}

func TestGoldenMatchesControlPlane(t *testing.T) {
	kr := NewKeyring(goldenSecret)
	if got := kr.Sign(goldenClaims); got != goldenToken {
		t.Fatalf("token %s", got)
	}
	c, err := kr.Verify(goldenToken, time.Unix(1800000100, 0))
	if err != nil || c.Host != "host_1" || c.Vol != "vol_1" || c.ReadOnly() {
		t.Fatalf("verify: %+v %v", c, err)
	}
	if _, err := kr.Verify(goldenToken, time.Unix(1800000600, 0)); err != ErrExpired {
		t.Fatalf("at expiry: %v", err)
	}
}

func TestRotationAndChecks(t *testing.T) {
	old, both := NewKeyring("old-secret-aaaaaaaaaaaa"), NewKeyring("new-secret-bbbbbbbbbbbb,old-secret-aaaaaaaaaaaa")
	tok := old.Mint("h", "v", RO, time.Minute)
	if _, err := both.Verify(tok, time.Now()); err != nil {
		t.Fatalf("rotation: %v", err)
	}
	if _, err := NewKeyring("new-secret-bbbbbbbbbbbb").Verify(tok, time.Now()); err != ErrUnknown {
		t.Fatalf("retired key: %v", err)
	}
	if _, err := both.Verify(tok[:len(tok)-2]+"AA", time.Now()); err != ErrBad {
		t.Fatalf("bad mac: %v", err)
	}
	future := both.Sign(Claims{Host: "h", Vol: "v", Mode: RO, Iat: time.Now().Add(time.Hour).Unix(), Exp: time.Now().Add(2 * time.Hour).Unix()})
	if _, err := both.Verify(future, time.Now()); err != ErrBad {
		t.Fatalf("future iat: %v", err)
	}
	if !HostOf("h/v", "h") || !HostOf("h/v/b", "h") || HostOf("hx/v", "h") || !HostOf("h", "h") {
		t.Fatal("HostOf")
	}
	a := Claims{Host: "h", Vol: "v", Iat: 10, Exp: 20}
	if Newer(a, Claims{Host: "h", Vol: "v", Iat: 9, Exp: 30}) || !Newer(a, Claims{Host: "h", Vol: "v", Iat: 10, Exp: 30}) || Newer(a, Claims{Host: "h", Vol: "w", Iat: 11, Exp: 30}) {
		t.Fatal("Newer")
	}
}
