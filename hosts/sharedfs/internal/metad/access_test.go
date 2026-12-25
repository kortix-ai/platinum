package metad

import (
	"bufio"
	"bytes"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/access"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

const testSecret = "test-shared-secret-0123456789"

var testKeys = access.NewKeyring(testSecret)

// accessEnv: a metad that checks credentials; enforce = -allow has "cred".
func accessEnv(t *testing.T, enforce bool) *tenv {
	return newEnv(t, func(c *Config) {
		c.AccessSecret = testSecret
		if enforce {
			c.Allow = "cred," + DefaultAllow
		}
	})
}

// helloResult: "" when metad admitted the hello, else its error.
func helloResult(t *testing.T, addr string, h wire2.Hello) string {
	t.Helper()
	nc := mustDial(t, addr)
	defer nc.Close()
	wire.WriteFrame(nc, wire2.FHello, h)
	nc.SetReadDeadline(time.Now().Add(10 * time.Second))
	typ, js, _, err := wire.ReadFrame(bufio.NewReader(nc))
	if err != nil {
		t.Fatal(err)
	}
	if typ == wire2.FHelloOK {
		return ""
	}
	var em wire.ErrorMsg
	json.Unmarshal(js, &em)
	return em.Error
}

func hello(vol, cid, cred string) wire2.Hello {
	return wire2.Hello{Volume: vol, ClientID: cid, Epoch: "e1", Create: true, Subscribe: true, Cred: cred}
}

func (e *tenv) dialCred(vol, cid, cred string) *tc {
	return dialHello(e.t, mustDial(e.t, e.ops), hello(vol, cid, cred))
}

func sendCred(t *testing.T, c *tc, tok string) {
	c.wmu.Lock()
	defer c.wmu.Unlock()
	if err := wire.WriteFrame(c.nc, wire2.FCred, wire2.Cred{Cred: tok}); err != nil {
		t.Fatal(err)
	}
}

func wantRefused(t *testing.T, got, sub string) {
	t.Helper()
	if got == "" || !strings.Contains(got, sub) {
		t.Fatalf("hello: got %q, want a refusal containing %q", got, sub)
	}
}

func TestAccessHelloWithoutCredential(t *testing.T) {
	e := accessEnv(t, true)
	wantRefused(t, helloResult(t, e.ops, hello("va", "h1/va", "")), "credential is required")
	if n := e.s.stats.access.refused.Load(); n != 1 {
		t.Fatalf("refused=%d", n)
	}
	// rollout: the key without "cred" in -allow admits it and counts it
	e2 := accessEnv(t, false)
	if got := helloResult(t, e2.ops, hello("va", "h1/va", "")); got != "" {
		t.Fatalf("rollout hello refused: %s", got)
	}
	if n := e2.s.stats.access.uncredentialed.Load(); n != 1 {
		t.Fatalf("uncredentialed=%d", n)
	}
	// but a credential that is presented is checked even then
	bad := access.NewKeyring("some-other-secret-abcdefgh").Mint("h1", "va", access.RW, time.Minute)
	wantRefused(t, helloResult(t, e2.ops, hello("va", "h1/va", bad)), "unknown key")
}

func TestAccessOtherVolumeOrHost(t *testing.T) {
	e := accessEnv(t, true)
	credA := testKeys.Mint("h1", "va", access.RW, time.Minute)
	if got := helloResult(t, e.ops, hello("va", "h1/va", credA)); got != "" {
		t.Fatalf("own volume refused: %s", got)
	}
	wantRefused(t, helloResult(t, e.ops, hello("vb", "h1/vb", credA)), "another volume")
	wantRefused(t, helloResult(t, e.ops, hello("va", "h2/va", credA)), "another host")
	wantRefused(t, helloResult(t, e.ops, hello("va", "h1x/va", credA)), "another host")
	// both handover slots of one host share the credential
	if got := helloResult(t, e.ops, hello("va", "h1/va/b", credA)); got != "" {
		t.Fatalf("slot b refused: %s", got)
	}
	// a tampered claim set fails the signature
	parts := strings.Split(credA, ".")
	forged := testKeys.Mint("h1", "vb", access.RW, time.Minute)
	fparts := strings.Split(forged, ".")
	wantRefused(t, helloResult(t, e.ops, hello("vb", "h1/vb", parts[0]+"."+fparts[1]+"."+parts[2])), "invalid")
	// a credentialed session may not reach a second volume through fork/land
	c := e.dialCred("va", "h1/va", credA)
	for _, op := range []string{wire2.OFork, wire2.OLand} {
		r := c.doL(wire2.ReqL{Req: wire2.Req{Op: op, Name2: "vb"}})
		if r.Errno != wire2.EACCES {
			t.Fatalf("%s: errno %d, want EACCES", op, r.Errno)
		}
	}
}

func TestAccessReadOnly(t *testing.T) {
	e := accessEnv(t, true)
	rw := e.dialCred("va", "h1/va", testKeys.Mint("h1", "va", access.RW, time.Minute))
	rw.ok(create(root, "f"))
	rw.ok(mkdir(root, "d"))

	ro := e.dialCred("va", "h2/va", testKeys.Mint("h2", "va", access.RO, time.Minute))
	if ro.hok.Access == nil || ro.hok.Access.Mode != access.RO {
		t.Fatalf("HelloOK.Access = %+v", ro.hok.Access)
	}
	ro.ok(wire2.Req{Op: wire2.OLookup, Parent: root, Name: "f"})
	ro.ok(wire2.Req{Op: wire2.OReaddir, Ino: root})
	for _, r := range []wire2.Req{create(root, "g"), mkdir(root, "e"), {Op: wire2.OUnlink, Parent: root, Name: "f"},
		{Op: wire2.ORename, Parent: root, Name: "f", Parent2: root, Name2: "f2"}, {Op: wire2.OAllocInos}} {
		ro.errno(r, wire2.EROFS)
	}
	if r := ro.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OLease, Ino: root}}); r.Errno != wire2.EROFS {
		t.Fatalf("lease: errno %d, want EROFS", r.Errno)
	}
	if r := ro.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OLock, Ino: root}, LockType: wire2.LockWrite}); r.Errno != wire2.EROFS {
		t.Fatalf("write lock on RO cred: errno %d, want EROFS", r.Errno)
	}
	ro.ok(wire2.Req{Op: wire2.OLookup, Parent: root, Name: "f"}) // still served
	// a read-only scope never creates a volume
	wantRefused(t, helloResult(t, e.ops, hello("vnew", "h2/vnew", testKeys.Mint("h2", "vnew", access.RO, time.Minute))), "")
	// widened in band (the host gained a read/write attachment)
	sendCred(t, ro, testKeys.Mint("h2", "va", access.RW, 2*time.Minute))
	select {
	case a := <-ro.credk:
		if a.Mode != access.RW {
			t.Fatalf("FCredOK %+v", a)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no FCredOK")
	}
	ro.ok(create(root, "g"))
}

func TestAccessExpiryAndRefresh(t *testing.T) {
	e := accessEnv(t, true)
	c := e.dialCred("va", "h1/va", testKeys.Mint("h1", "va", access.RW, 3*time.Second))
	c.ok(create(root, "f"))
	time.Sleep(time.Second)
	sendCred(t, c, testKeys.Mint("h1", "va", access.RW, 6*time.Second))
	select {
	case <-c.credk:
	case <-time.After(5 * time.Second):
		t.Fatal("no FCredOK")
	}
	time.Sleep(3 * time.Second) // past the first credential's expiry
	c.ok(wire2.Req{Op: wire2.OLookup, Parent: root, Name: "f"})
	// not renewed (the host's last attachment left): metad ends the session
	select {
	case <-c.dead:
	case <-time.After(8 * time.Second):
		t.Fatal("session outlived its credential")
	}
	select {
	case msg := <-c.ferr:
		if !strings.Contains(msg, "expired") {
			t.Fatalf("ended with %q", msg)
		}
	default:
		t.Fatal("no FError at expiry")
	}
	if n := e.s.stats.access.expired.Load(); n != 1 {
		t.Fatalf("expired=%d", n)
	}
}

func TestAccessReplayedOldCredential(t *testing.T) {
	e := accessEnv(t, true)
	now := time.Now()
	old := testKeys.Sign(access.Claims{Host: "h1", Vol: "va", Mode: access.RW, Iat: now.Add(-2 * time.Hour).Unix(), Exp: now.Add(-time.Hour).Unix(), Nonce: "old"})
	wantRefused(t, helloResult(t, e.ops, hello("va", "h1/va", old)), "expired")

	// an older (still unexpired) credential replayed onto a session that
	// was refreshed past it is refused and ends the session
	older := testKeys.Sign(access.Claims{Host: "h1", Vol: "va", Mode: access.RW, Iat: now.Add(-30 * time.Second).Unix(), Exp: now.Add(time.Minute).Unix(), Nonce: "older"})
	c := e.dialCred("va", "h1/va", testKeys.Mint("h1", "va", access.RW, 2*time.Minute))
	sendCred(t, c, older)
	select {
	case <-c.dead:
	case <-time.After(8 * time.Second):
		t.Fatal("replayed credential accepted")
	}
	select {
	case msg := <-c.ferr:
		if !strings.Contains(msg, "older") {
			t.Fatalf("ended with %q", msg)
		}
	default:
		t.Fatal("no FError")
	}
	// and a refresh for another volume is refused too
	c2 := e.dialCred("va", "h1/va", testKeys.Mint("h1", "va", access.RW, time.Minute))
	sendCred(t, c2, testKeys.Mint("h1", "vb", access.RW, 2*time.Minute))
	select {
	case <-c2.dead:
	case <-time.After(8 * time.Second):
		t.Fatal("refresh for another volume accepted")
	}
}

func TestAllowCredEntry(t *testing.T) {
	if !AllowRequiresCred("cred,10.0.0.0/8") || AllowRequiresCred(DefaultAllow) {
		t.Fatal("AllowRequiresCred")
	}
	ps, err := ParseAllow("cred,10.0.0.0/8")
	if err != nil || len(ps) != 1 {
		t.Fatalf("ParseAllow: %v %v", ps, err)
	}
	if _, err := New(Config{Allow: "cred", Chunks: t.TempDir()}, NewMemKV()); err == nil {
		t.Fatal(`-allow "cred" without the secret must not start`)
	}
}

// A fork credential (one volume read, another written) admits the fork
// between its two volumes, and nothing else.
func TestAccessForkCredential(t *testing.T) {
	e := accessEnv(t, true)
	rw := e.dialCred("va", "h1/va", testKeys.Mint("h1", "va", access.RW, time.Minute))
	rw.ok(create(root, "f"))

	// the one-volume credential, either mode, still may not fork
	rw.errno(wire2.Req{Op: wire2.OFork, Name2: "vf"}, wire2.EACCES)
	ro := e.dialCred("va", "h2/va", testKeys.Mint("h2", "va", access.RO, time.Minute))
	if r := ro.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OFork, Name2: "vf"}}); r.Errno == 0 {
		t.Fatal("a read-only credential forked")
	}

	ab := testKeys.MintFork("cp", "va", "vb", time.Minute)
	// not admitted on a third volume, nor for another host
	wantRefused(t, helloResult(t, e.ops, hello("vc", "cp", ab)), "another volume")
	wantRefused(t, helloResult(t, e.ops, hello("va", "cpx", ab)), "another host")

	s := e.dialCred("va", "cp", ab)
	if s.hok.Access == nil || s.hok.Access.Mode != access.RO {
		t.Fatalf("HelloOK.Access = %+v (the source is read only)", s.hok.Access)
	}
	s.ok(wire2.Req{Op: wire2.OLookup, Parent: root, Name: "f"})
	// no write of the source, no fork into another volume
	s.errno(create(root, "g"), wire2.EACCES)
	s.errno(wire2.Req{Op: wire2.OFork, Name2: "vc"}, wire2.EACCES)
	s.errno(wire2.Req{Op: wire2.OLand, Name2: "vb"}, wire2.EACCES)
	if r := s.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OLease, Ino: root}}); r.Errno != wire2.EACCES {
		t.Fatalf("lease: errno %d, want EACCES", r.Errno)
	}
	s.fork("vb", "")

	// on the target: not the fork (it reads the source), nor writes
	tg := e.dialCred("vb", "cp", testKeys.MintFork("cp", "va", "vb", time.Minute))
	tg.ok(wire2.Req{Op: wire2.OLookup, Parent: root, Name: "f"})
	tg.errno(wire2.Req{Op: wire2.OFork, Name2: "va"}, wire2.EACCES)
	tg.errno(create(root, "g"), wire2.EACCES)
	// a credential for B into A does not fork B into C
	ba := e.dialCred("vb", "cp", testKeys.MintFork("cp", "vb", "va", time.Minute))
	ba.errno(wire2.Req{Op: wire2.OFork, Name2: "vc"}, wire2.EACCES)

	// land (on the parent, of the child): parent written, child read
	pw := e.dialCred("va", "cp", testKeys.MintFork("cp", "vb", "va", time.Minute))
	if r := pw.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OLand, Name2: "vb"}, LandMode: wire2.LandCheck}); r.Errno == wire2.EACCES {
		t.Fatalf("land: %d %s", r.Errno, r.Detail)
	}
	pw.errno(wire2.Req{Op: wire2.OLand, Name2: "vc"}, wire2.EACCES)
	pw.errno(create(root, "g"), wire2.EACCES)

	// the fork is a volume of its own: written with its one-volume credential
	fw := e.dialCred("vb", "h1/vb", testKeys.Mint("h1", "vb", access.RW, time.Minute))
	if fw.look(root, "f") == nil {
		t.Fatal("the fork does not read its source")
	}
	fw.ok(create(root, "g"))
}

// A fork credential's session ends at its expiry, an expired one is refused
// at hello, and a refresh may not change its volumes.
func TestAccessForkCredentialExpiry(t *testing.T) {
	e := accessEnv(t, true)
	e.dialCred("va", "h1/va", testKeys.Mint("h1", "va", access.RW, time.Minute)).ok(create(root, "f"))
	now := time.Now()
	old := testKeys.Sign(access.Claims{Host: "cp", Vol: "vb", Src: "va", Mode: access.RW, Iat: now.Add(-2 * time.Hour).Unix(), Exp: now.Add(-time.Hour).Unix(), Nonce: "old"})
	wantRefused(t, helloResult(t, e.ops, hello("va", "cp", old)), "expired")
	c := e.dialCred("va", "cp", testKeys.MintFork("cp", "va", "vb", 2*time.Second))
	select {
	case <-c.dead:
	case <-time.After(8 * time.Second):
		t.Fatal("session outlived its fork credential")
	}
	c2 := e.dialCred("va", "cp", testKeys.MintFork("cp", "va", "vb", time.Minute))
	sendCred(t, c2, testKeys.Mint("cp", "va", access.RW, 2*time.Minute))
	select {
	case <-c2.dead:
	case <-time.After(8 * time.Second):
		t.Fatal("a refresh changed the credential's volumes")
	}
}

// ---- cost: hello and steady-state ops, with and without a credential ----

func benchEnv(b *testing.B, secret string) (*Server, string) {
	cfg := DefaultConfig()
	cfg.Prefix, cfg.Chunks, cfg.Fsync, cfg.AccessSecret = "sfsbench", b.TempDir(), false, secret
	s, err := New(cfg, NewMemKV())
	if err != nil {
		b.Fatal(err)
	}
	ol, _ := net.Listen("tcp", "127.0.0.1:0")
	hl, _ := net.Listen("tcp", "127.0.0.1:0")
	s.Serve(ol, hl)
	b.Cleanup(s.Close)
	return s, ol.Addr().String()
}

func benchHello(b *testing.B, secret string) {
	_, addr := benchEnv(b, secret)
	cred := ""
	if secret != "" {
		cred = access.NewKeyring(secret).Mint("h1", "vb", access.RW, time.Hour)
	}
	h := wire2.Hello{Volume: "vb", ClientID: "h1/vb", Epoch: "e1", Create: true, Cred: cred}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		nc, err := net.Dial("tcp", addr)
		if err != nil {
			b.Fatal(err)
		}
		wire.WriteFrame(nc, wire2.FHello, h)
		if typ, _, _, err := wire.ReadFrame(nc); err != nil || typ != wire2.FHelloOK {
			b.Fatalf("hello %d %v", typ, err)
		}
		nc.Close()
	}
}

func BenchmarkHelloNoCredential(b *testing.B) { benchHello(b, "") }
func BenchmarkHelloCredential(b *testing.B)   { benchHello(b, testSecret) }

func benchOps(b *testing.B, secret string) {
	_, addr := benchEnv(b, secret)
	cred := ""
	if secret != "" {
		cred = access.NewKeyring(secret).Mint("h1", "vb", access.RW, time.Hour)
	}
	t := &testing.T{}
	c := dialHello(t, mustDialB(b, addr), wire2.Hello{Volume: "vb", ClientID: "h1/vb", Epoch: "e1", Create: true, Cred: cred})
	r := c.do(create(root, "f"))
	ino := r.Inode.Ino
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if r := c.do(wire2.Req{Op: wire2.OGetattr, Ino: ino}); r.Errno != 0 {
			b.Fatal(r.Errno)
		}
	}
}

func mustDialB(b *testing.B, addr string) net.Conn {
	nc, err := net.Dial("tcp", addr)
	if err != nil {
		b.Fatal(err)
	}
	return nc
}

func BenchmarkGetattrNoCredential(b *testing.B) { benchOps(b, "") }
func BenchmarkGetattrCredential(b *testing.B)   { benchOps(b, testSecret) }

// asOtherHost serves e's chunk port to requests as if they came from
// another host (source 10.1.2.3): metad lets its own host's through.
func asOtherHost(t *testing.T, e *tenv) string {
	h := e.s.httpHandler()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.RemoteAddr = "10.1.2.3:40000"
		h.ServeHTTP(w, r)
	}))
	t.Cleanup(srv.Close)
	return strings.TrimPrefix(srv.URL, "http://")
}

// chunkReq sends one chunk request to a metad's chunk port with tok (if
// any) in wire2.AccessHeader; it answers the status.
func chunkReq(t *testing.T, addr, method, path, tok string, body []byte) int {
	t.Helper()
	var rd io.Reader
	if body != nil {
		rd = bytes.NewReader(body)
	}
	req, _ := http.NewRequest(method, "http://"+addr+path, rd)
	if tok != "" {
		req.Header.Set(wire2.AccessHeader, tok)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	io.Copy(io.Discard, resp.Body)
	resp.Body.Close()
	return resp.StatusCode
}

func orgCred(org string, exp time.Time) string {
	now := time.Now()
	return testKeys.Sign(access.Claims{Host: "h1", Vol: "va", Mode: access.RW, Iat: now.Add(-time.Hour).Unix(), Exp: exp.Unix(), Nonce: "n1", Org: org})
}

// The chunk port (:7601) took ?o=<any org> from any allowed source with no
// credential: any host could write junk into any org's store (filling the
// disk every org shares) or read chunks by hash. A presented credential now
// scopes a request to its org; with "chunkcred" in -allow one is required.
// Without it (the rollout) a request without one is still served, counted.
func TestChunkHTTPRequiresCredentialAndOrg(t *testing.T) {
	data := []byte("a chunk of org A")
	sha := shaHex(data)
	credA := orgCred("orgA", time.Now().Add(time.Hour))
	expired := orgCred("orgA", time.Now().Add(-time.Minute))
	missing, _ := json.Marshal([]string{sha})
	all := func(t *testing.T, addr, q, tok string) [4]int {
		return [4]int{
			chunkReq(t, addr, "PUT", "/chunk/"+sha+q, tok, data),
			chunkReq(t, addr, "GET", "/chunk/"+sha+q, tok, nil),
			chunkReq(t, addr, "HEAD", "/chunk/"+sha+q, tok, nil),
			chunkReq(t, addr, "POST", "/chunks/missing"+q, tok, missing),
		}
	}
	ok := [4]int{200, 200, 200, 200}

	t.Run("enforced", func(t *testing.T) {
		e := newEnv(t, func(c *Config) { c.AccessSecret, c.Allow = testSecret, "cred,chunkcred,"+DefaultAllow })
		other := asOtherHost(t, e)
		if got := all(t, other, "?o=orgA", ""); got != [4]int{401, 401, 401, 401} {
			t.Fatalf("no credential: %v, want 401s", got)
		}
		if got := all(t, other, "?o=orgB", credA); got != [4]int{403, 403, 403, 403} {
			t.Fatalf("org A's credential on org B's store: %v, want 403s", got)
		}
		for _, tok := range []string{expired, "sfa1.garbage.mac"} {
			if got := all(t, other, "?o=orgA", tok); got != [4]int{401, 401, 401, 401} {
				t.Fatalf("credential %.12s: %v, want 401s", tok, got)
			}
		}
		if got := all(t, other, "?o=orgA", credA); got != ok {
			t.Fatalf("org A's credential on its store: %v", got)
		}
		// the base store every org store reads through: read, never written
		if got := all(t, other, "", credA); got != [4]int{403, 200, 200, 200} {
			t.Fatalf("org A's credential, no org: %v", got)
		}
		if got := all(t, other, "?o=orgB", e.s.peerCred()); got != ok {
			t.Fatalf("a peer metad's credential: %v", got)
		}
		if n := e.s.stats.access.chunkRefused.Load(); n != 17 {
			t.Fatalf("chunk_refused=%d, want 17", n)
		}
		// the file API and tools on metad's own host need none
		if got := all(t, e.http, "?o=orgA", ""); got != ok {
			t.Fatalf("from this host without a credential: %v", got)
		}
	})

	t.Run("rollout", func(t *testing.T) {
		e := newEnv(t, func(c *Config) { c.AccessSecret = testSecret })
		other := asOtherHost(t, e)
		if got := all(t, other, "?o=orgA", ""); got != ok {
			t.Fatalf("no credential, not enforced: %v", got)
		}
		if got := all(t, other, "?o=orgA", expired); got != ok {
			t.Fatalf("expired credential, not enforced: %v", got)
		}
		if got := all(t, other, "?o=orgB", credA); got != [4]int{403, 403, 403, 403} {
			t.Fatalf("org A's credential on org B's store, not enforced: %v, want 403s", got)
		}
		if got := all(t, other, "?o=orgA", credA); got != ok {
			t.Fatalf("org A's credential on its store: %v", got)
		}
		a := e.s.Stats()["access"].(map[string]int64)
		if a["chunk_uncredentialed"] != 4 || a["chunk_bad_credential"] != 4 || a["chunk_refused"] != 4 || a["chunk_credentialed"] != 4 {
			t.Fatalf("access counters %v", a)
		}
	})

	t.Run("peer", func(t *testing.T) {
		// replica requests of a metad to its peer carry its credential
		peer := newEnv(t, func(c *Config) { c.AccessSecret, c.Allow = testSecret, "chunkcred,"+DefaultAllow })
		e := newEnv(t, func(c *Config) { c.AccessSecret, c.Peer = testSecret, "http://"+asOtherHost(t, peer) })
		if st := chunkReq(t, e.http, "PUT", "/chunk/"+sha+"?o=orgA", credA, data); st != 200 || !peer.s.chunks.Has(sha) {
			t.Fatalf("replicated put: %d, on the peer: %v", st, peer.s.chunks.Has(sha))
		}
		only := []byte("only on the peer")
		peer.s.chunks.putLocal(shaHex(only), only)
		if st := chunkReq(t, e.http, "GET", "/chunk/"+shaHex(only), credA, nil); st != 200 {
			t.Fatalf("read through the peer: %d", st)
		}
	})

	t.Run("no key", func(t *testing.T) { // nothing checked, as on the ops port
		e := newEnv(t, nil)
		if got := all(t, asOtherHost(t, e), "?o=orgB", credA); got != ok {
			t.Fatalf("no key configured: %v", got)
		}
	})
}

// A chunk PUT writes only with a credential that writes: a read-only one is
// refused (it reads as before). X-Sfs-Replica (stored with no admission and
// no copy on to the peer) is honoured only with a peer metad's credential:
// from anyone else it is refused, credentialed or not.
func TestChunkPutReadOnlyAndReplica(t *testing.T) {
	data := []byte("a chunk of org A, written")
	sha := shaHex(data)
	now := time.Now()
	ro := testKeys.Sign(access.Claims{Host: "h1", Vol: "va", Mode: access.RO, Iat: now.Add(-time.Hour).Unix(), Exp: now.Add(time.Hour).Unix(), Nonce: "n2", Org: "orgA"})
	credA := orgCred("orgA", now.Add(time.Hour))
	replicaPut := func(t *testing.T, addr, tok string) int {
		t.Helper()
		req, _ := http.NewRequest("PUT", "http://"+addr+"/chunk/"+sha+"?o=orgA", bytes.NewReader(data))
		req.Header.Set("X-Sfs-Replica", "1")
		if tok != "" {
			req.Header.Set(wire2.AccessHeader, tok)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		io.Copy(io.Discard, resp.Body)
		resp.Body.Close()
		return resp.StatusCode
	}
	for _, mode := range []string{"enforced", "rollout"} {
		t.Run(mode, func(t *testing.T) {
			allow := DefaultAllow
			if mode == "enforced" {
				allow = "cred,chunkcred," + DefaultAllow
			}
			e := newEnv(t, func(c *Config) { c.AccessSecret, c.Allow = testSecret, allow })
			other := asOtherHost(t, e)
			if st := chunkReq(t, other, "PUT", "/chunk/"+sha+"?o=orgA", ro, data); st != 403 {
				t.Fatalf("read-only credential PUT: %d, want 403", st)
			}
			if st := replicaPut(t, other, credA); st != 403 {
				t.Fatalf("replica PUT with a volume's credential: %d, want 403", st)
			}
			if st := replicaPut(t, other, ""); st != 403 && st != 401 {
				t.Fatalf("replica PUT with no credential: %d, want refused", st)
			}
			if st := replicaPut(t, other, e.s.peerCred()); st != 200 {
				t.Fatalf("replica PUT with the peer credential: %d", st)
			}
			if st := chunkReq(t, other, "GET", "/chunk/"+sha+"?o=orgA", ro, nil); st != 200 {
				t.Fatalf("read-only credential GET: %d", st)
			}
		})
	}
}

// /stats answers its counters to any allowed source (alerting reads them
// over the private network) but names tenants' volumes only to this host;
// /keymap is this host's only.
func TestStatsAndKeymapOfOtherHosts(t *testing.T) {
	e := newEnv(t, nil)
	e.dial("tenant-vol", "A", false, "")
	get := func(addr, path string) (int, map[string]any) {
		resp, err := http.Get("http://" + addr + path)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var m map[string]any
		json.NewDecoder(resp.Body).Decode(&m)
		return resp.StatusCode, m
	}
	if st, m := get(e.http, "/stats"); st != 200 || m["volumes"].(map[string]any)["tenant-vol"] == nil {
		t.Fatalf("/stats from this host: %d, volumes %v", st, m["volumes"])
	}
	if st, _ := get(e.http, "/keymap"); st != 200 {
		t.Fatalf("/keymap from this host: %d", st)
	}
	other := asOtherHost(t, e)
	st, m := get(other, "/stats")
	if st != 200 || m["volumes"] != nil || m["chunks"] == nil || m["ops_total"] == nil || m["access"] == nil {
		t.Fatalf("/stats from another host: %d volumes=%v chunks=%v", st, m["volumes"], m["chunks"] != nil)
	}
	if st, _ := get(other, "/keymap"); st != 403 {
		t.Fatalf("/keymap from another host: %d, want 403", st)
	}
}

// A mux (hostd) connection names, per request, the guest session it acts
// for (ReqL.SCid). That id was taken as is: a host with a credential for
// the volume could act as another host's client, and read-only scope still
// allows unlease, renew and unlock, so it could release that host's lease
// from under it. A session's client id must now be of the connection's
// credential host, as a hello's must.
func TestMuxSessionCidBoundToCredentialHost(t *testing.T) {
	e := accessEnv(t, true)
	h2 := e.dialCred("va", "h2/va", testKeys.Mint("h2", "va", access.RW, time.Hour))
	dir := h2.ok(mkdir(root, "d")).Inode.Ino
	gen := h2.mustLease(dir)
	mux := dialHello(t, mustDial(t, e.ops), wire2.Hello{Volume: "va", ClientID: "h1/hostd/va/0", Epoch: "m1", Mux: true,
		Cred: testKeys.Mint("h1", "va", access.RO, time.Hour)})
	as := func(scid string, r wire2.ReqL) *wire2.RespL {
		r.SCid, r.SEp, r.SOid = scid, "e1", mux.id.Load()+1000
		return mux.doL(r)
	}
	for _, r := range []wire2.ReqL{
		{Req: wire2.Req{Op: wire2.OUnlease, Ino: dir}, Gen: gen},
		{Req: wire2.Req{Op: wire2.ORenew}},
		{Req: wire2.Req{Op: wire2.OUnlock, Ino: dir}, LockKind: wire2.LockFlock, LockOwner: 1},
		{Req: wire2.Req{Op: wire2.OLookup, Parent: root, Name: "d"}},
	} {
		if got := as("h2/va", r); got.Errno != wire2.EACCES {
			t.Fatalf("%s as another host's client: errno %d (%s), want EACCES", r.Op, got.Errno, got.Detail)
		}
	}
	// the lease is still h2's: its batch under it commits
	if r := h2.batch(dir, gen, wire2.Req{Op: wire2.OMkdir, Parent: dir, Name: "still-mine", ID: 1}); r.Errno != 0 {
		t.Fatalf("h2's batch after the refused unlease: errno %d %s", r.Errno, r.Detail)
	}
	// its own host's sessions run, as hostd sends them
	if r := as("h1/va", wire2.ReqL{Req: wire2.Req{Op: wire2.OLookup, Parent: root, Name: "d"}}); r.Errno != 0 || r.Inode == nil || r.Inode.Ino != dir {
		t.Fatalf("own host's session: errno %d %s", r.Errno, r.Detail)
	}
	if r := as("h1", wire2.ReqL{Req: wire2.Req{Op: wire2.ORenew}}); r.Errno != 0 {
		t.Fatalf("the host id itself: errno %d %s", r.Errno, r.Detail)
	}
}
