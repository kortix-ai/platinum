package access

import (
	"strings"
	"testing"
	"time"
)

// golden: the control plane signs the same text (apps/api/src/vol/sharedfsAccess.test.ts).
const (
	goldenSecret = "test-shared-secret-0123456789"
	goldenToken  = "sfa1.eyJoIjoiaG9zdF8xIiwidiI6InZvbF8xIiwibSI6InJ3IiwiaWF0IjoxODAwMDAwMDAwLCJleHAiOjE4MDAwMDA2MDAsIm4iOiIwMDExMjIzM2FhYmJjY2RkIiwiayI6IjMwNDY3NmU5In0.qnCa5grpCan6BM9BWkFJs8CsYNbTw6Yh3O1gaOCz8EU"
)

var goldenClaims = Claims{Host: "host_1", Vol: "vol_1", Mode: RW, Iat: 1800000000, Exp: 1800000600, Nonce: "00112233aabbccdd"}

// goldenOrg: a one-volume credential naming the volume's org, as the
// control plane signs it (sharedfsAccess.test.ts GOLDEN_ORG).
const goldenOrg = "sfa1.eyJoIjoiaG9zdF8xIiwidiI6InZvbF8xIiwibSI6InJ3IiwiaWF0IjoxODAwMDAwMDAwLCJleHAiOjE4MDAwMDA2MDAsIm4iOiIwMDExMjIzM2FhYmJjY2RkIiwiayI6IjMwNDY3NmU5IiwibyI6Im9yZ18xIn0.MXx3O1ycJkG9970hdgyrti-Zq3k26LeMKeBswA-w6hk"

func TestGoldenOrg(t *testing.T) {
	kr := NewKeyring(goldenSecret)
	c := goldenClaims
	c.Org = "org_1"
	if got := kr.Sign(c); got != goldenOrg {
		t.Fatalf("token %s", got)
	}
	if v, err := kr.Verify(goldenOrg, time.Unix(1800000100, 0)); err != nil || v.Org != "org_1" {
		t.Fatalf("verify: %+v %v", v, err)
	}
}

// goldenFork: a fork credential (vol_1 read, vol_2 written), as the control
// plane signs it too.
const goldenFork = "sfa2.eyJoIjoiY29udHJvbC1wbGFuZSIsInYiOiJ2b2xfMiIsInMiOiJ2b2xfMSIsIm0iOiJydyIsImlhdCI6MTgwMDAwMDAwMCwiZXhwIjoxODAwMDAwMTIwLCJuIjoiMDAxMTIyMzNhYWJiY2NkZCIsImsiOiIzMDQ2NzZlOSJ9.K6n3PlbIFNd1PVzewAKBMH1VVUUfrSz9-obUO2mGCxQ"

var goldenForkClaims = Claims{Host: "control-plane", Vol: "vol_2", Src: "vol_1", Mode: RW, Iat: 1800000000, Exp: 1800000120, Nonce: "00112233aabbccdd"}

func TestGoldenForkMatchesControlPlane(t *testing.T) {
	kr := NewKeyring(goldenSecret)
	if got := kr.Sign(goldenForkClaims); got != goldenFork {
		t.Fatalf("token %s", got)
	}
	c, err := kr.Verify(goldenFork, time.Unix(1800000100, 0))
	if err != nil || !c.Fork() || c.Src != "vol_1" || c.Vol != "vol_2" || c.ReadOnly() {
		t.Fatalf("verify: %+v %v", c, err)
	}
	if _, err := kr.Verify(goldenFork, time.Unix(1800000120, 0)); err != ErrExpired {
		t.Fatalf("at expiry: %v", err)
	}
}

// A verifier that predates fork credentials (it takes the sfa1. prefix
// only) rejects one: it never reads it as a credential for Vol alone.
func TestForkCredentialFormat(t *testing.T) {
	kr := NewKeyring(goldenSecret)
	if strings.HasPrefix(goldenFork, tokenPrefix) {
		t.Fatal("a fork credential carries the one-volume prefix")
	}
	if strings.HasPrefix(goldenToken, forkPrefix) {
		t.Fatal("a one-volume credential carries the fork prefix")
	}
	// the one-volume prefix over two-volume claims, re-signed: refused
	body := goldenFork[:strings.LastIndexByte(goldenFork, '.')]
	relabeled := tokenPrefix + body[len(forkPrefix):]
	relabeled += "." + sign(kr.keys[0].k, relabeled)
	if _, err := kr.Verify(relabeled, time.Unix(1800000100, 0)); err != ErrBad {
		t.Fatalf("two volumes under sfa1.: %v", err)
	}
	// and the fork prefix on one-volume claims
	body = goldenToken[:strings.LastIndexByte(goldenToken, '.')]
	relabeled = forkPrefix + body[len(tokenPrefix):]
	relabeled += "." + sign(kr.keys[0].k, relabeled)
	if _, err := kr.Verify(relabeled, time.Unix(1800000100, 0)); err != ErrBad {
		t.Fatalf("one volume under sfa2.: %v", err)
	}
	// a fork credential reads one volume and writes another
	now := time.Now()
	for _, c := range []Claims{
		{Host: "h", Vol: "v", Src: "v", Mode: RW, Iat: now.Unix(), Exp: now.Add(time.Minute).Unix()},
		{Host: "h", Vol: "v", Src: "w", Mode: RO, Iat: now.Unix(), Exp: now.Add(time.Minute).Unix()},
	} {
		if _, err := kr.Verify(kr.Sign(c), now); err != ErrBad {
			t.Fatalf("%+v: %v", c, err)
		}
	}
	if c, err := kr.Verify(kr.MintFork("h", "src", "dst", time.Minute), now); err != nil || c.Src != "src" || c.Vol != "dst" {
		t.Fatalf("MintFork: %+v %v", c, err)
	}
	// a refresh keeps the volumes
	a := Claims{Host: "h", Vol: "v", Src: "s", Iat: 10, Exp: 20}
	if Newer(a, Claims{Host: "h", Vol: "v", Iat: 11, Exp: 30}) || !Newer(a, Claims{Host: "h", Vol: "v", Src: "s", Iat: 11, Exp: 30}) {
		t.Fatal("Newer across Src")
	}
}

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
