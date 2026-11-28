package main

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
	"time"
)

// testMintSharedfsCred signs a credential as the control plane does
// (apps/api/src/vol/sharedfsAccess.ts), for tests against a real metad.
func testMintSharedfsCred(secret, host, vol, mode string, ttlS int64) string {
	m := hmac.New(sha256.New, []byte(secret))
	m.Write([]byte("sharedfs access v1"))
	key := m.Sum(nil)
	kid := sha256.Sum256(key)
	now := time.Now().Unix()
	js, _ := json.Marshal(struct {
		H   string `json:"h"`
		V   string `json:"v"`
		M   string `json:"m"`
		Iat int64  `json:"iat"`
		Exp int64  `json:"exp"`
		N   string `json:"n"`
		K   string `json:"k"`
	}{host, vol, mode, now, now + ttlS, fmt.Sprint(time.Now().UnixNano()), hex.EncodeToString(kid[:4])})
	body := "sfa1." + base64.RawURLEncoding.EncodeToString(js)
	s := hmac.New(sha256.New, key)
	s.Write([]byte(body))
	return body + "." + base64.RawURLEncoding.EncodeToString(s.Sum(nil))
}

func fakeSharedfsCred(mode string, iat, exp int64, nonce string) string {
	js, _ := json.Marshal(map[string]any{"h": "host_t", "v": "vol", "m": mode, "iat": iat, "exp": exp, "n": nonce, "k": "x"})
	return "sfa1." + base64.RawURLEncoding.EncodeToString(js) + ".sig"
}

func TestSharedfsCredRenewal(t *testing.T) {
	origURL, origHost, origRoot := cpURL, hostID, dataRoot
	t.Cleanup(func() { cpURL, hostID, dataRoot = origURL, origHost, origRoot })
	dataRoot, hostID = t.TempDir(), "host_t"
	now := time.Now().Unix()
	var asked []string
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/internal/hosts/host_t/vol/sharedfs/credentials" {
			http.NotFound(w, r)
			return
		}
		var b struct{ VolumeIds []string }
		json.NewDecoder(r.Body).Decode(&b)
		asked = b.VolumeIds
		// vol_gone has no attachment left on this host: nothing for it
		fmt.Fprintf(w, `{"credentials":[{"volumeId":"vol_a","mode":"rw","token":%q,"expiresAt":%d}]}`, fakeSharedfsCred("rw", now, now+600, "n2"), now+600)
	}))
	defer cp.Close()
	cpURL = cp.URL

	for _, v := range []string{"vol_a", "vol_gone"} {
		os.MkdirAll(sharedfsDir(v), 0o700)
	}
	// vol_a: past the renewal age, most of its lifetime left; vol_gone:
	// fresh, but its attachment left
	os.WriteFile(sharedfsCredFile("vol_a"), []byte(fakeSharedfsCred("rw", now-130, now+470, "n1")), 0o600)
	os.WriteFile(sharedfsCredFile("vol_gone"), []byte(fakeSharedfsCred("rw", now, now+600, "g")), 0o600)
	if !sharedfsCredStale("vol_a", time.Now()) || sharedfsCredStale("vol_gone", time.Now()) {
		t.Fatal("renewal age rule")
	}
	// a short-lived credential still renews at half its lifetime
	os.WriteFile(sharedfsCredFile("vol_gone"), []byte(fakeSharedfsCred("rw", now-40, now+20, "g")), 0o600)
	if !sharedfsCredStale("vol_gone", time.Now()) {
		t.Fatal("half-life rule for a short lifetime")
	}
	os.WriteFile(sharedfsCredFile("vol_gone"), []byte(fakeSharedfsCred("rw", now, now+600, "g")), 0o600)
	sharedfsRenewCreds([]string{"vol_a", "vol_gone"}, false)
	if len(asked) != 1 || asked[0] != "vol_a" {
		t.Fatalf("asked for %v, want only the stale vol_a", asked)
	}
	if c, ok := sharedfsReadCred("vol_a"); !ok || c.Nonce != "n2" {
		t.Fatalf("vol_a not renewed: %+v", c)
	}
	sharedfsRenewCreds([]string{"vol_a", "vol_gone"}, true)
	if _, err := os.Stat(sharedfsCredFile("vol_gone")); !os.IsNotExist(err) {
		t.Fatal("the credential of a volume with no attachment left was kept")
	}
	if !sharedfsRefused("vol_gone") || sharedfsRefused("vol_a") {
		t.Fatalf("refused: vol_gone %v vol_a %v, want only vol_gone", sharedfsRefused("vol_gone"), sharedfsRefused("vol_a"))
	}
	// an unanswered call refuses nothing new and clears nothing
	cpURL = "http://127.0.0.1:1"
	sharedfsRenewCreds([]string{"vol_a", "vol_gone"}, true)
	if !sharedfsRefused("vol_gone") || sharedfsRefused("vol_a") {
		t.Fatal("an unanswered call changed what the control plane refused")
	}
	cpURL = cp.URL
	sharedfsForgetRefusal("vol_gone")

	// a read/write attachment arriving on a read-only credential renews at once
	os.WriteFile(sharedfsCredFile("vol_a"), []byte(fakeSharedfsCred("ro", now, now+600, "r")), 0o600)
	if sharedfsCredStale("vol_a", time.Now()) {
		t.Fatal("ro credential with no writer stale")
	}
	volSharesMu.Lock()
	saved := volShares
	volShares = map[string]map[string]volShareAtt{"sbx": {"att": {VolumeID: "vol_a", Kind: sharedfsKind}}}
	volSharesMu.Unlock()
	t.Cleanup(func() { volSharesMu.Lock(); volShares = saved; volSharesMu.Unlock() })
	if !sharedfsCredStale("vol_a", time.Now()) {
		t.Fatal("ro credential not widened for a writer")
	}
}
