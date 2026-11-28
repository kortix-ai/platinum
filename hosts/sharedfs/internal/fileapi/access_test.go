package fileapi

import (
	"bytes"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/access"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/client2"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
)

// credRig: metad and the file API both requiring credentials (-allow has
// "cred"), keyed by the shared secret testToken.
func credRig(t *testing.T) (*rig, *access.Keyring) {
	t.Helper()
	cfg := metad.DefaultConfig()
	cfg.Prefix, cfg.Chunks, cfg.Fsync = "sfstest", t.TempDir(), false
	cfg.AccessSecret, cfg.Allow = testToken, "cred,"+metad.DefaultAllow
	s, err := metad.New(cfg, metad.NewMemKV())
	if err != nil {
		t.Fatal(err)
	}
	ol, _ := net.Listen("tcp", "127.0.0.1:0")
	hl, _ := net.Listen("tcp", "127.0.0.1:0")
	s.Serve(ol, hl)
	keys := access.NewKeyring(testToken)
	r := &rig{t: t, ops: ol.Addr().String(), http: hl.Addr().String()}
	r.api, err = New(Config{Metad: r.ops, MetadHTTP: r.http, Token: testToken, Cache: t.TempDir(), Idle: time.Minute,
		Keys: keys, RequireCred: true})
	if err != nil {
		t.Fatal(err)
	}
	r.srv = httptest.NewServer(r.api.Handler())
	t.Cleanup(func() { r.srv.Close(); r.api.Close(); s.Close() })
	return r, keys
}

// doCred: a file API call with a credential (and no bearer) or, cred "",
// with the bearer only.
func (r *rig) doCred(method, vol, op string, q url.Values, body []byte, cred string) resp {
	r.t.Helper()
	u := r.srv.URL + "/v1/volumes/" + vol + "/" + op + "?" + q.Encode()
	var rd io.Reader
	if body != nil {
		rd = bytes.NewReader(body)
	}
	req, _ := http.NewRequest(method, u, rd)
	if cred != "" {
		req.Header.Set("X-Sfs-Access", cred)
	} else {
		req.Header.Set("Authorization", "Bearer "+testToken)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		r.t.Fatal(err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	return resp{res.StatusCode, b, res.Header}
}

func TestFileAPICredentials(t *testing.T) {
	r, keys := credRig(t)
	putQ := url.Values{"path": {"/a.txt"}, "mkdirs": {"1"}}
	rwA := keys.Mint(CPHost, "va", access.RW, time.Minute)
	roA := keys.Mint(CPHost, "va", access.RO, time.Minute)

	if x := r.doCred("PUT", "va", "file", putQ, []byte("x"), ""); x.status != 401 {
		t.Fatalf("bearer only: %d %s", x.status, x.body)
	}
	if x := r.doCred("PUT", "vb", "file", putQ, []byte("x"), rwA); x.status != 403 {
		t.Fatalf("volume A's credential on B: %d %s", x.status, x.body)
	}
	if x := r.doCred("PUT", "va", "file", putQ, []byte("x"), keys.Mint("h1", "va", access.RW, time.Minute)); x.status != 403 {
		t.Fatalf("a host's credential: %d %s", x.status, x.body)
	}
	if x := r.doCred("PUT", "va", "file", putQ, []byte("x"), roA); x.status != 403 {
		t.Fatalf("read-only credential wrote: %d %s", x.status, x.body)
	}
	expired := keys.Sign(access.Claims{Host: CPHost, Vol: "va", Mode: access.RW, Iat: time.Now().Add(-time.Hour).Unix(), Exp: time.Now().Add(-time.Minute).Unix(), Nonce: "x"})
	if x := r.doCred("GET", "va", "list", url.Values{"path": {"/"}}, nil, expired); x.status != 401 {
		t.Fatalf("expired credential: %d %s", x.status, x.body)
	}
	// the API's own sessions to metad (writer and read sessions) carry
	// credentials it signs: metad requires them here
	if x := r.doCred("PUT", "va", "file", putQ, []byte("hello"), rwA); x.status != 201 {
		t.Fatalf("put: %d %s", x.status, x.body)
	}
	x := r.doCred("GET", "va", "read", url.Values{"path": {"/a.txt"}}, nil, roA)
	if x.status != 200 || string(x.body) != "hello" {
		t.Fatalf("read: %d %s", x.status, x.body)
	}
	if x := r.doCred("GET", "va", "list", url.Values{"path": {"/"}}, nil, roA); x.status != 200 {
		t.Fatalf("list: %d %s", x.status, x.body)
	}
}

// doFork: POST /fork of vol into child with a fork credential (ForkHeader)
// and, when one is given, a one-volume credential next to it.
func (r *rig) doFork(vol, child, forkCred, cred string) resp {
	r.t.Helper()
	req, _ := http.NewRequest("POST", r.srv.URL+"/v1/volumes/"+vol+"/fork?"+url.Values{"child": {child}}.Encode(), nil)
	if forkCred != "" {
		req.Header.Set(ForkHeader, forkCred)
	}
	if cred != "" {
		req.Header.Set("X-Sfs-Access", cred)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		r.t.Fatal(err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	return resp{res.StatusCode, b, res.Header}
}

// A fork where metad and the file API require credentials: the control
// plane's fork credential (source read, new volume written) is what admits it.
func TestFileAPIForkCredential(t *testing.T) {
	r, keys := credRig(t)
	if x := r.doCred("PUT", "va", "file", url.Values{"path": {"/a.txt"}}, []byte("hello"), keys.Mint(CPHost, "va", access.RW, time.Minute)); x.status != 201 {
		t.Fatalf("put: %d %s", x.status, x.body)
	}
	ab := keys.MintFork(CPHost, "va", "vb", time.Minute)

	// the one-volume credential, either mode, does not fork
	for _, c := range []string{keys.Mint(CPHost, "va", access.RW, time.Minute), keys.Mint(CPHost, "va", access.RO, time.Minute)} {
		if x := r.doFork("va", "vb", "", c); x.status != 401 {
			t.Fatalf("one-volume credential forked: %d %s", x.status, x.body)
		}
	}
	// a credential for A plus B: not from C, not into C, not a host's
	if x := r.doFork("vc", "vb", ab, ""); x.status != 403 {
		t.Fatalf("fork from C: %d %s", x.status, x.body)
	}
	if x := r.doFork("va", "vc", ab, ""); x.status != 403 {
		t.Fatalf("fork into C: %d %s", x.status, x.body)
	}
	if x := r.doFork("va", "vb", keys.MintFork("h1", "va", "vb", time.Minute), ""); x.status != 403 {
		t.Fatalf("a host's fork credential: %d %s", x.status, x.body)
	}
	// expired
	now := time.Now()
	expired := keys.Sign(access.Claims{Host: CPHost, Vol: "vb", Src: "va", Mode: access.RW, Iat: now.Add(-time.Hour).Unix(), Exp: now.Add(-time.Minute).Unix(), Nonce: "x"})
	if x := r.doFork("va", "vb", expired, ""); x.status != 401 {
		t.Fatalf("expired fork credential: %d %s", x.status, x.body)
	}
	// a fork credential is good for nothing but the fork
	if x := r.doCred("PUT", "vb", "file", url.Values{"path": {"/b.txt"}}, []byte("b"), ab); x.status != 403 {
		t.Fatalf("a fork credential wrote: %d %s", x.status, x.body)
	}
	if x := r.doCred("GET", "va", "list", url.Values{"path": {"/"}}, nil, ab); x.status != 403 {
		t.Fatalf("a fork credential listed: %d %s", x.status, x.body)
	}

	// the fork, with the one-volume credential next to it as the control
	// plane sends it
	if x := r.doFork("va", "vb", ab, keys.Mint(CPHost, "va", access.RW, time.Minute)); x.status != 201 {
		t.Fatalf("fork: %d %s", x.status, x.body)
	}
	x := r.doCred("GET", "vb", "read", url.Values{"path": {"/a.txt"}}, nil, keys.Mint(CPHost, "vb", access.RO, time.Minute))
	if x.status != 200 || string(x.body) != "hello" {
		t.Fatalf("read the fork: %d %s", x.status, x.body)
	}
	if x := r.doCred("PUT", "vb", "file", url.Values{"path": {"/b.txt"}}, []byte("b"), keys.Mint(CPHost, "vb", access.RW, time.Minute)); x.status != 201 {
		t.Fatalf("write the fork: %d %s", x.status, x.body)
	}
	// a fork of a volume never written: an empty root
	if x := r.doFork("vnew", "vnew-fork", keys.MintFork(CPHost, "vnew", "vnew-fork", time.Minute), ""); x.status != 201 {
		t.Fatalf("fork of an empty volume: %d %s", x.status, x.body)
	}
}

// A host mount with a credential source: refused without one, and renewed
// in band across the first credential's expiry.
func TestMountCredentialRefresh(t *testing.T) {
	r, keys := credRig(t)
	cfg := client2.Config{Metad: r.ops, HTTP: r.http, Vol: "va", Cache: t.TempDir(), ID: "h1/va", Mountpoint: "/x"}
	c, err := client2.New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if err := c.Start(); err == nil {
		c.Close()
		t.Fatal("a mount without a credential was admitted")
	}

	var mu sync.Mutex
	tok := keys.Mint("h1", "va", access.RW, 3*time.Second)
	nonces := make(chan string, 16)
	cfg.Cache = t.TempDir()
	cfg.Cred = func() string { mu.Lock(); defer mu.Unlock(); return tok }
	cfg.CredPoll = 100 * time.Millisecond
	cfg.OnCred = func(n string) { nonces <- n }
	c, err = client2.New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	first := <-nonces
	time.Sleep(time.Second)
	mu.Lock()
	tok = keys.Mint("h1", "va", access.RW, time.Minute)
	mu.Unlock()
	select {
	case n := <-nonces:
		if n == first {
			t.Fatal("refresh reported the old nonce")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the refreshed credential was not accepted")
	}
	time.Sleep(3 * time.Second) // past the first credential's expiry
	if x := r.doCred("PUT", "va", "file", url.Values{"path": {"/b.txt"}}, []byte("b"), keys.Mint(CPHost, "va", access.RW, time.Minute)); x.status != 201 {
		t.Fatalf("put: %d %s", x.status, x.body)
	}
	if st := c.Stats(); st == nil {
		t.Fatal("no stats")
	}
	select {
	case n := <-nonces:
		t.Fatalf("the mount reconnected (nonce %s): the refresh did not hold the session", n)
	default:
	}
}
