package regionalcache

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

func signTestGrant(t *testing.T, kid string, private ed25519.PrivateKey, payload GrantPayload) string {
	t.Helper()
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	encoded := base64.RawURLEncoding.EncodeToString(raw)
	signature := ed25519.Sign(private, []byte(CacheGrantPurpose+"\x00"+kid+"\x00"+encoded))
	return "v1." + kid + "." + encoded + "." + base64.RawURLEncoding.EncodeToString(signature)
}

func testGrantKeys(t *testing.T) (ed25519.PublicKey, ed25519.PrivateKey) {
	t.Helper()
	public, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return public, private
}

func TestGrantVerifierValidatesSignatureAndBindings(t *testing.T) {
	public, private := testGrantKeys(t)
	now := time.Unix(2_000_000_000, 0)
	verifier, err := NewGrantVerifier(map[string][]byte{"active-1": public}, "fr-par")
	if err != nil {
		t.Fatal(err)
	}
	verifier.now = func() time.Time { return now }
	payload := GrantPayload{
		Version: 1, Purpose: CacheGrantPurpose, HostID: "host_123", Region: "fr-par",
		Issued: now.Unix(), Expires: now.Add(45 * time.Second).Unix(),
	}
	got, err := verifier.Verify(signTestGrant(t, "active-1", private, payload))
	if err != nil {
		t.Fatal(err)
	}
	if got.HostID != payload.HostID || got.Region != payload.Region || got.Expires != payload.Expires {
		t.Fatalf("claims = %+v", got)
	}

	tests := map[string]func(GrantPayload) GrantPayload{
		"wrong region":  func(p GrantPayload) GrantPayload { p.Region = "nl-ams"; return p },
		"wrong purpose": func(p GrantPayload) GrantPayload { p.Purpose = "other"; return p },
		"expired": func(p GrantPayload) GrantPayload {
			p.Issued = now.Add(-45 * time.Second).Unix()
			p.Expires = now.Unix()
			return p
		},
		"excess lifetime": func(p GrantPayload) GrantPayload { p.Expires = now.Add(61 * time.Second).Unix(); return p },
		"future issued": func(p GrantPayload) GrantPayload {
			p.Issued = now.Add(6 * time.Second).Unix()
			p.Expires = now.Add(50 * time.Second).Unix()
			return p
		},
	}
	for name, mutate := range tests {
		t.Run(name, func(t *testing.T) {
			if _, err := verifier.Verify(signTestGrant(t, "active-1", private, mutate(payload))); err == nil {
				t.Fatal("invalid grant accepted")
			}
		})
	}
}

func TestGrantVerifierRejectsNonCanonicalAndWrongSignature(t *testing.T) {
	public, private := testGrantKeys(t)
	verifier, err := NewGrantVerifier(map[string][]byte{"active-1": public}, "fr-par")
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	token := signTestGrant(t, "active-1", private, GrantPayload{Version: 1, Purpose: CacheGrantPurpose, HostID: "host_123", Region: "fr-par", Issued: now.Unix(), Expires: now.Add(45 * time.Second).Unix()})
	parts := strings.Split(token, ".")
	parts[3] = strings.Repeat("A", len(parts[3]))
	if _, err := verifier.Verify(strings.Join(parts, ".")); err == nil {
		t.Fatal("wrong signature accepted")
	}
	if _, err := verifier.Verify(token + "="); err == nil {
		t.Fatal("non-canonical token accepted")
	}
}

func TestServerSignedGrantAndServeDataGate(t *testing.T) {
	public, private := testGrantKeys(t)
	verifier, err := NewGrantVerifier(map[string][]byte{"active-1": public}, "fr-par")
	if err != nil {
		t.Fatal(err)
	}
	store := newTestStore(t, 4096, 256, nil)
	server, err := NewServer(ServerConfig{Store: store, GrantVerifier: verifier, MaxConcurrentData: 8, MaxConcurrentGets: 4, MaxConcurrentPuts: 1})
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	grant := signTestGrant(t, "active-1", private, GrantPayload{Version: 1, Purpose: CacheGrantPurpose, HostID: "host_123", Region: "fr-par", Issued: now.Unix(), Expires: now.Add(45 * time.Second).Unix()})
	body := []byte("signed-data")
	path := "/v1/chunks/" + storeTestSHA(body)

	request := func(hostID string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPut, path, bytes.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+grant)
		req.Header.Set("X-Platinum-Host-ID", hostID)
		req.Header.Set("Content-Type", "application/octet-stream")
		rr := httptest.NewRecorder()
		server.Handler().ServeHTTP(rr, req)
		return rr
	}
	if rr := request("wrong-host"); rr.Code != http.StatusUnauthorized {
		t.Fatalf("wrong host status=%d", rr.Code)
	}
	if rr := request("host_123"); rr.Code != http.StatusCreated {
		t.Fatalf("signed grant status=%d body=%q", rr.Code, rr.Body.String())
	}
	server.SetServeData(false)
	if rr := request("host_123"); rr.Code != http.StatusServiceUnavailable {
		t.Fatalf("disabled data status=%d", rr.Code)
	}
	ready := httptest.NewRecorder()
	server.Handler().ServeHTTP(ready, httptest.NewRequest(http.MethodGet, "/readyz", nil))
	if ready.Code != http.StatusServiceUnavailable {
		t.Fatalf("disabled ready status=%d", ready.Code)
	}
	health := httptest.NewRecorder()
	server.Handler().ServeHTTP(health, httptest.NewRequest(http.MethodGet, "/healthz", nil))
	if health.Code != http.StatusOK {
		t.Fatalf("disabled health status=%d", health.Code)
	}
}

func TestGrantVerifierSupportsOrderedRotationKeyringAndRejectsUnknownKid(t *testing.T) {
	activePublic, activePrivate := testGrantKeys(t)
	previousPublic, previousPrivate := testGrantKeys(t)
	now := time.Now()
	verifier, err := NewGrantVerifier(map[string][]byte{"active-2": activePublic, "previous-1": previousPublic}, "fr-par")
	if err != nil {
		t.Fatal(err)
	}
	payload := GrantPayload{Version: 1, Purpose: CacheGrantPurpose, HostID: "host_123", Region: "fr-par", Issued: now.Unix(), Expires: now.Add(45 * time.Second).Unix()}
	for _, tc := range []struct {
		kid string
		key ed25519.PrivateKey
	}{{"active-2", activePrivate}, {"previous-1", previousPrivate}} {
		if _, err := verifier.Verify(signTestGrant(t, tc.kid, tc.key, payload)); err != nil {
			t.Fatalf("verify %s: %v", tc.kid, err)
		}
	}
	if _, err := verifier.Verify(signTestGrant(t, "unknown-3", activePrivate, payload)); err == nil {
		t.Fatal("unknown key id accepted")
	}
}

func TestGrantVerifierReplacementIsAtomicAndKeepsLastKnownGoodOnInvalidRing(t *testing.T) {
	oldPublic, oldPrivate := testGrantKeys(t)
	newPublic, newPrivate := testGrantKeys(t)
	verifier, err := NewGrantVerifier(map[string][]byte{"old": oldPublic}, "fr-par")
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	payload := GrantPayload{Version: 1, Purpose: CacheGrantPurpose, HostID: "host_123", Region: "fr-par", Issued: now.Unix(), Expires: now.Add(45 * time.Second).Unix()}
	oldGrant := signTestGrant(t, "old", oldPrivate, payload)
	newGrant := signTestGrant(t, "new", newPrivate, payload)
	if err := verifier.ReplacePublicKeys(map[string][]byte{"broken": {1}}); err == nil {
		t.Fatal("invalid replacement keyring accepted")
	}
	if _, err := verifier.Verify(oldGrant); err != nil {
		t.Fatalf("last-known-good grant rejected after invalid replacement: %v", err)
	}

	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < 100; j++ {
				_ = verifier.ReplacePublicKeys(map[string][]byte{"old": oldPublic, "new": newPublic})
				_, _ = verifier.Verify(oldGrant)
				_, _ = verifier.Verify(newGrant)
			}
		}()
	}
	wg.Wait()
	if _, err := verifier.Verify(oldGrant); err != nil {
		t.Fatalf("overlap old grant rejected: %v", err)
	}
	if _, err := verifier.Verify(newGrant); err != nil {
		t.Fatalf("overlap new grant rejected: %v", err)
	}
}

func TestDecodeGrantPublicKeyRing(t *testing.T) {
	active, _ := testGrantKeys(t)
	previous, _ := testGrantKeys(t)
	raw, err := json.Marshal(GrantPublicKeyRing{ActiveKeyID: "active-2", Keys: []GrantPublicKey{
		{KeyID: "active-2", PublicKey: base64.RawURLEncoding.EncodeToString(active)},
		{KeyID: "previous-1", PublicKey: base64.RawURLEncoding.EncodeToString(previous)},
	}})
	if err != nil {
		t.Fatal(err)
	}
	keys, activeKid, err := DecodeGrantPublicKeyRing(string(raw))
	if err != nil || activeKid != "active-2" || !bytes.Equal(keys["previous-1"], previous) {
		t.Fatalf("kid=%q keys=%v err=%v", activeKid, keys, err)
	}
	for _, invalid := range []string{
		`{"active_kid":"missing","keys":[{"kid":"active","public_key":"` + base64.RawURLEncoding.EncodeToString(active) + `"}]}`,
		`{"active_kid":"active","keys":[{"kid":"previous","public_key":"` + base64.RawURLEncoding.EncodeToString(previous) + `"},{"kid":"active","public_key":"` + base64.RawURLEncoding.EncodeToString(active) + `"}]}`,
		`{"active_kid":"active","keys":[{"kid":"active","public_key":"` + base64.RawURLEncoding.EncodeToString(active) + `"},{"kid":"active","public_key":"` + base64.RawURLEncoding.EncodeToString(previous) + `"}]}`,
	} {
		if _, _, err := DecodeGrantPublicKeyRing(invalid); err == nil {
			t.Fatalf("invalid keyring accepted: %s", invalid)
		}
	}
}

func TestDecodeGrantPublicKeyRequiresCanonicalRawEd25519Key(t *testing.T) {
	public, _ := testGrantKeys(t)
	encoded := base64.RawURLEncoding.EncodeToString(public)
	got, err := DecodeGrantPublicKey(encoded)
	if err != nil || !bytes.Equal(got, public) {
		t.Fatalf("got=%x err=%v", got, err)
	}
	for _, invalid := range []string{encoded + "=", "not-base64", base64.RawURLEncoding.EncodeToString(public[:31])} {
		if _, err := DecodeGrantPublicKey(invalid); err == nil {
			t.Fatalf("invalid public key %q accepted", invalid)
		}
	}
}
