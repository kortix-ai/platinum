package main

import (
	"encoding/hex"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"
)

// The gateway exists so a cell runner never holds a credential that can reach
// another org. These tests are about that sentence: what a valid identity may
// touch, what an invalid one learns, and what a hostile key cannot do.

func resetCellS3(t *testing.T) {
	t.Helper()
	// Point the host secret at a temp file. Credentials are DERIVED from it, so
	// every mint now touches the filesystem — and the default path is
	// /var/platinum, which a test process usually cannot create.
	//
	// CI found this, not me: as root in a container the directory is creatable
	// and every test passed; as CI's user cellS3HostSecret() errored, mint
	// returned a nil identity, and the tests that discard that error with `_`
	// dereferenced it. The failure surfaced as a nil-pointer panic inside
	// TestGatewayScopesTheKeyThatReachesTheProvider, which is nowhere near the
	// cause.
	//
	// Isolating it here rather than in each test: this helper already owns
	// per-test isolation of the registry, and a mint that silently depends on
	// host state is exactly what it exists to prevent.
	// Admission counters are global too, and this helper never cleared them. A
	// test that leaves a slot held makes the NEXT test's refusal look like the
	// code under test — the same class of cross-test bleed the registry reset
	// below exists to stop.
	cellS3AdmitMu.Lock()
	cellS3InFlight = map[string]int{}
	cellS3OrgFlight = map[string]int{}
	cellS3TotalFlight = 0
	cellS3AdmitMu.Unlock()

	oldSecret := cellS3HostSecretPath
	cellS3HostSecretPath = filepath.Join(t.TempDir(), "cell-s3-host-secret")
	cellS3SecretMu.Lock()
	cellS3SecretOnce = nil
	cellS3SecretMu.Unlock()
	t.Cleanup(func() {
		cellS3HostSecretPath = oldSecret
		cellS3SecretMu.Lock()
		cellS3SecretOnce = nil
		cellS3SecretMu.Unlock()
	})
	cellS3Mu.Lock()
	cellS3ByAccessKey = map[string]*cellS3Identity{}
	cellS3BySandbox = map[string]*cellS3Identity{}
	cellS3Mu.Unlock()
	t.Cleanup(func() {
		cellS3Mu.Lock()
		cellS3ByAccessKey = map[string]*cellS3Identity{}
		cellS3BySandbox = map[string]*cellS3Identity{}
		cellS3Mu.Unlock()
	})
}

// ── the prefix fence ────────────────────────────────────────────────────────

func TestCellS3ScopeKeyPinsEveryKeyUnderItsFleet(t *testing.T) {
	for _, raw := range []string{
		gk("deploy/current.json"),
		"/" + gk("deploy/current.json"),
		gk("log/node-a/000001.ltx"),
		gk("a//b"),
		gk("a/./b"),
		"workers//" + testCellWorker + "/./k",
	} {
		got, err := cellS3ScopeKey(tf("org_1"), raw)
		if err != nil {
			t.Fatalf("scope %q: %v", raw, err)
		}
		if !strings.HasPrefix(got, "orgs/org_1/workers/"+testCellWorker+"/") {
			t.Fatalf("scope %q produced %q, which is outside the fleet's folder", raw, got)
		}
	}
	// The three spellings of one object really do land on one key.
	a, _ := cellS3ScopeKey(tf("org_1"), gk("a/b"))
	b, _ := cellS3ScopeKey(tf("org_1"), gk("a//b"))
	c, _ := cellS3ScopeKey(tf("org_1"), "/"+gk("./a/./b"))
	if a != b || b != c {
		t.Fatalf("equivalent keys diverged: %q %q %q", a, b, c)
	}
}

// The whole point. Every one of these is a real traversal attempt.
func TestCellS3ScopeKeyRefusesEveryEscape(t *testing.T) {
	for _, raw := range []string{
		"..",
		"../org_2/secrets",
		"a/../../org_2/secrets",
		"deploy/../../../etc/passwd",
		"/../org_2/",
		"a/b/..",
	} {
		for _, k := range []string{raw, gk(raw)} {
			if got, err := cellS3ScopeKey(tf("org_1"), k); err == nil {
				t.Fatalf("escape %q was ACCEPTED as %q", k, got)
			}
		}
	}
	if _, err := cellS3ScopeKey(tf("org_1"), gk("a\x00b")); err == nil {
		t.Fatal("a NUL in a key must be refused, not truncated by something downstream")
	}
	if _, err := cellS3ScopeKey(tf(""), gk("a")); err == nil {
		t.Fatal("no org means no prefix to fence against — must refuse")
	}
}

// A literal "..bar" or "foo..bar" is a legal S3 key and not an escape. Refusing
// it would break real callers for nothing.
func TestCellS3ScopeKeyOnlyRefusesTheDotDotSEGMENT(t *testing.T) {
	for _, raw := range []string{"..bar", "foo..bar", "a/..b/c", "a/b../c"} {
		if _, err := cellS3ScopeKey(tf("org_1"), gk(raw)); err != nil {
			t.Fatalf("%q is a legal key, not an escape: %v", raw, err)
		}
	}
}

func TestCellS3OrgsCannotCollideThroughTheirIDs(t *testing.T) {
	// org_1 must not be able to reach anything belonging to org_10, which a
	// naive HasPrefix on "orgs/org_1" would allow.
	full, _ := cellS3ScopeKey(tf("org_10"), gk("secret"))
	if _, ok := cellS3UnscopeKey(tf("org_1"), full); ok {
		t.Fatalf("org_1 unscoped org_10's key %q — the separator is load-bearing", full)
	}
	own, _ := cellS3ScopeKey(tf("org_1"), gk("secret"))
	if got, ok := cellS3UnscopeKey(tf("org_1"), own); !ok || got != gk("secret") {
		t.Fatalf("round trip failed: %q %v", got, ok)
	}
}

// A key the provider returned that is NOT under the prefix means the forward
// path is broken. Passing it through would leak a neighbour's key into a
// listing, which is exactly the failure this gateway prevents.
func TestCellS3UnscopeRefusesAForeignKey(t *testing.T) {
	for _, foreign := range []string{
		"orgs/org_2/workers/" + testCellWorker + "/secret", // another org, same Worker name
		"orgs/org_1/workers/other/secret",                  // a sibling Worker in the same org
		"orgs/org_1/deploy/current.json",                   // the org root
		"orgs/org_1/workers/" + testCellWorker,             // the folder's own name, not inside it
		"chunks/deadbeef",                                  // outside every org
	} {
		if got, ok := cellS3UnscopeKey(tf("org_1"), foreign); ok {
			t.Fatalf("a foreign key survived the return path: %q -> %q", foreign, got)
		}
	}
}

func TestCellS3ListPrefixKeepsPartialSegments(t *testing.T) {
	// "logs/2026-08-2" must stay a partial-segment prefix, or a listing that
	// walks a date range silently returns everything.
	got, err := cellS3CleanPrefixArg(tf("org_1"), gk("log/2026-08-2"))
	if err != nil {
		t.Fatal(err)
	}
	if got != "orgs/org_1/workers/"+testCellWorker+"/log/2026-08-2" {
		t.Fatalf("partial segment lost: %q", got)
	}
	// An empty prefix is the FLEET's folder, never the org root or the bucket.
	empty, _ := cellS3CleanPrefixArg(tf("org_1"), "")
	if empty != "orgs/org_1/workers/"+testCellWorker+"/" {
		t.Fatalf("empty prefix must scope to the fleet, got %q", empty)
	}
	if _, err := cellS3CleanPrefixArg(tf("org_1"), "../org_2/"); err == nil {
		t.Fatal("a traversing prefix must be refused like a traversing key")
	}
}

// ── identity ────────────────────────────────────────────────────────────────

func TestMintCellS3IdentityIsIdempotentPerSandbox(t *testing.T) {
	resetCellS3(t)
	a, err := mintCellS3Identity("sbx_A", "org_1", testCellWorker, "10.42.0.5")
	if err != nil {
		t.Fatal(err)
	}
	b, err := mintCellS3Identity("sbx_A", "org_1", testCellWorker, "10.42.0.5")
	if err != nil {
		t.Fatal(err)
	}
	if a.AccessKey != b.AccessKey || a.SecretKey != b.SecretKey {
		t.Fatal("a second mint rotated a credential the guest is already using")
	}
	// And a second sandbox gets a genuinely different one.
	c, err := mintCellS3Identity("sbx_B", "org_1", testCellWorker, "10.42.0.6")
	if err != nil {
		t.Fatal(err)
	}
	if c.AccessKey == a.AccessKey || c.SecretKey == a.SecretKey {
		t.Fatal("two sandboxes share a credential")
	}
}

func TestMintCellS3IdentityRefusesToRebindAnOrg(t *testing.T) {
	resetCellS3(t)
	if _, err := mintCellS3Identity("sbx_A", "org_1", testCellWorker, "10.42.0.5"); err != nil {
		t.Fatal(err)
	}
	if _, err := mintCellS3Identity("sbx_A", "org_2", testCellWorker, "10.42.0.5"); err == nil {
		t.Fatal("re-binding a live credential to another org would move the prefix it can reach")
	}
	// The same credential moving to a sibling Worker is the same failure inside
	// one org: the folder it reaches would change under a running guest.
	if _, err := mintCellS3Identity("sbx_A", "org_1", "other", "10.42.0.5"); err == nil {
		t.Fatal("re-binding a live credential to another Worker would move the folder it can reach")
	}
}

// Guest addresses are recycled. A credential that outlives its sandbox is one
// waiting to be inherited — the same hazard the peer allowlist has at L2.
func TestReleaseCellS3IdentityRevokesImmediately(t *testing.T) {
	resetCellS3(t)
	id := mustMintCellS3(t, "sbx_A", "org_1", "10.42.0.5")
	if lookupCellS3Identity(id.AccessKey) == nil {
		t.Fatal("minted key does not resolve")
	}
	releaseCellS3Identity("sbx_A")
	if lookupCellS3Identity(id.AccessKey) != nil {
		t.Fatal("a released credential still resolves")
	}

	// A re-mint for the SAME SANDBOX now reissues the SAME key, and that is a
	// deliberate change rather than a regression.
	//
	// This test used to assert the opposite — that a re-mint produced a fresh
	// key — which was true while credentials were random, and which broke when
	// they became derived. The property it was really guarding is the line
	// above: a released credential stops RESOLVING. Derivation decides what a
	// key IS; only membership of the live map decides whether it is accepted.
	//
	// Reissuing is what makes restart recovery possible at all, and it is safe
	// because a sandbox id is a ULID that is never reused: the only thing that
	// can re-mint sbx_A's credential is sbx_A coming back, which is recovery.
	again, err := mintCellS3Identity("sbx_A", "org_1", testCellWorker, "10.42.0.5")
	if err != nil {
		t.Fatal(err)
	}
	if again.AccessKey != id.AccessKey {
		t.Fatal("a recovered sandbox must get the credential its guest is already using")
	}
	// …and it is accepted again only because it is back in the map.
	if lookupCellS3Identity(again.AccessKey) == nil {
		t.Fatal("the re-minted credential does not resolve")
	}
}

func TestCellS3AccessKeysAreIdentifiableAndUnguessable(t *testing.T) {
	resetCellS3(t)
	seen := map[string]bool{}
	for i := 0; i < 64; i++ {
		id, err := mintCellS3Identity(fmt.Sprintf("sbx_%d", i), "org_1", testCellWorker, "")
		if err != nil {
			t.Fatal(err)
		}
		if !strings.HasPrefix(id.AccessKey, cellS3AccessKeyPrefix) {
			t.Fatalf("a leaked key must be identifiable on sight: %q", id.AccessKey)
		}
		if seen[id.AccessKey] || seen[id.SecretKey] {
			t.Fatal("collision in 64 mints — the entropy source is wrong")
		}
		seen[id.AccessKey], seen[id.SecretKey] = true, true
		if len(id.SecretKey) < 40 {
			t.Fatalf("secret is only %d chars", len(id.SecretKey))
		}
	}
}

// ── request authentication ──────────────────────────────────────────────────

const cellS3TestRegion = "fr-par"

// signCellS3 builds a correctly signed request, so a test can then break
// exactly one thing about it.
func signCellS3(t *testing.T, id *cellS3Identity, method, target string, now time.Time, hdrs map[string]string) *http.Request {
	t.Helper()
	r := httptest.NewRequest(method, target, nil)
	r.RemoteAddr = "10.42.0.5:41000"
	amzDate := now.UTC().Format("20060102T150405Z")
	r.Header.Set("X-Amz-Date", amzDate)
	r.Header.Set("X-Amz-Content-Sha256", "UNSIGNED-PAYLOAD")
	for k, v := range hdrs {
		r.Header.Set(k, v)
	}
	names := []string{"host", "x-amz-content-sha256", "x-amz-date"}
	for k := range hdrs {
		names = append(names, strings.ToLower(k))
	}
	sort.Strings(names)
	signed := strings.Join(names, ";")
	ch, err := canonicalGatewayHeaders(r, signed)
	if err != nil {
		t.Fatal(err)
	}
	canonical := strings.Join([]string{
		method, canonicalGatewayPath(r.URL), canonicalGatewayQuery(r.URL), ch, signed, "UNSIGNED-PAYLOAD",
	}, "\n")
	scopeDate := amzDate[:8]
	scope := scopeDate + "/" + cellS3TestRegion + "/s3/aws4_request"
	sts := "AWS4-HMAC-SHA256\n" + amzDate + "\n" + scope + "\n" + sha256Hex([]byte(canonical))
	key := hmacSHA256([]byte("AWS4"+id.SecretKey), []byte(scopeDate))
	key = hmacSHA256(key, []byte(cellS3TestRegion))
	key = hmacSHA256(key, []byte("s3"))
	key = hmacSHA256(key, []byte("aws4_request"))
	sig := hex.EncodeToString(hmacSHA256(key, []byte(sts)))
	r.Header.Set("Authorization", fmt.Sprintf(
		"AWS4-HMAC-SHA256 Credential=%s/%s,SignedHeaders=%s,Signature=%s",
		id.AccessKey, scope, signed, sig))
	return r
}

func TestAuthenticateCellS3AcceptsAProperlySignedRequest(t *testing.T) {
	resetCellS3(t)
	id := mustMintCellS3(t, "sbx_A", "org_1", "10.42.0.5")
	now := time.Now().UTC()
	got, err := authenticateCellS3(signCellS3(t, id, "GET", "/bkt/deploy/current.json", now, nil), cellS3TestRegion, now)
	if err != nil {
		t.Fatalf("a correctly signed request was refused: %v", err)
	}
	if got.SandboxID != "sbx_A" || got.OrgID != "org_1" {
		t.Fatalf("resolved the wrong identity: %+v", got)
	}
}

// ONE org's key must not sign for another org's prefix — and the only way it
// could is if the identity were taken from anywhere but the key id.
func TestAuthenticateCellS3ResolvesTheOrgFromTheKeyNotTheRequest(t *testing.T) {
	resetCellS3(t)
	a := mustMintCellS3(t, "sbx_A", "org_1", "10.42.0.5")
	mustMintCellS3(t, "sbx_B", "org_2", "10.42.0.6")
	now := time.Now().UTC()
	// org_1's key, asking for a path that names org_2. The identity must still
	// be org_1 — the prefix is applied from it, so the path cannot influence it.
	got, err := authenticateCellS3(signCellS3(t, a, "GET", "/bkt/orgs/org_2/secret", now, nil), cellS3TestRegion, now)
	if err != nil {
		t.Fatal(err)
	}
	if got.OrgID != "org_1" {
		t.Fatalf("the request path changed the resolved org to %q", got.OrgID)
	}
	if scoped, err := cellS3ScopeKey(got.fleet(), "orgs/org_2/secret"); err == nil {
		t.Fatalf("a path naming another org was accepted as %q", scoped)
	}
	// Spelled inside its own folder it is just an odd key name, and stays there.
	scoped, err := cellS3ScopeKey(got.fleet(), gk("orgs/org_2/secret"))
	if err != nil || !strings.HasPrefix(scoped, "orgs/org_1/workers/"+testCellWorker+"/") {
		t.Fatalf("a path naming another org escaped: %q (%v)", scoped, err)
	}
}

func TestAuthenticateCellS3RefusesEveryTamperedRequest(t *testing.T) {
	resetCellS3(t)
	id := mustMintCellS3(t, "sbx_A", "org_1", "10.42.0.5")
	other := mustMintCellS3(t, "sbx_B", "org_2", "10.42.0.6")
	now := time.Now().UTC()

	cases := map[string]func() *http.Request{
		"unknown access key": func() *http.Request {
			r := signCellS3(t, id, "GET", "/bkt/k", now, nil)
			r.Header.Set("Authorization", strings.Replace(r.Header.Get("Authorization"), id.AccessKey, "PTCELLNOPE", 1))
			return r
		},
		"another sandbox's key id with this signature": func() *http.Request {
			r := signCellS3(t, id, "GET", "/bkt/k", now, nil)
			r.Header.Set("Authorization", strings.Replace(r.Header.Get("Authorization"), id.AccessKey, other.AccessKey, 1))
			return r
		},
		"path changed after signing": func() *http.Request {
			r := signCellS3(t, id, "GET", "/bkt/k", now, nil)
			r.URL.Path = "/bkt/other"
			return r
		},
		"query changed after signing": func() *http.Request {
			r := signCellS3(t, id, "GET", "/bkt/?list-type=2&prefix=a", now, nil)
			r.URL.RawQuery = "list-type=2&prefix=b"
			return r
		},
		"method changed after signing": func() *http.Request {
			r := signCellS3(t, id, "GET", "/bkt/k", now, nil)
			r.Method = "DELETE"
			return r
		},
		"wrong region in scope": func() *http.Request {
			r := signCellS3(t, id, "GET", "/bkt/k", now, nil)
			r.Header.Set("Authorization", strings.Replace(r.Header.Get("Authorization"), "/"+cellS3TestRegion+"/", "/nl-ams/", 1))
			return r
		},
		"expired signature": func() *http.Request {
			old := now.Add(-30 * time.Minute)
			return signCellS3(t, id, "GET", "/bkt/k", old, nil)
		},
		"signature from the future": func() *http.Request {
			return signCellS3(t, id, "GET", "/bkt/k", now.Add(30*time.Minute), nil)
		},
		"scope date disagrees with X-Amz-Date": func() *http.Request {
			r := signCellS3(t, id, "GET", "/bkt/k", now, nil)
			d := now.UTC().Format("20060102")
			r.Header.Set("Authorization", strings.Replace(r.Header.Get("Authorization"), "Credential="+id.AccessKey+"/"+d, "Credential="+id.AccessKey+"/19990101", 1))
			return r
		},
		"duplicate Authorization headers": func() *http.Request {
			r := signCellS3(t, id, "GET", "/bkt/k", now, nil)
			r.Header.Add("Authorization", r.Header.Get("Authorization"))
			return r
		},
		"duplicate credential field": func() *http.Request {
			r := signCellS3(t, id, "GET", "/bkt/k", now, nil)
			r.Header.Set("Authorization", r.Header.Get("Authorization")+",Credential=x/y/z/s3/aws4_request")
			return r
		},
		"no payload hash": func() *http.Request {
			r := signCellS3(t, id, "GET", "/bkt/k", now, nil)
			r.Header.Del("X-Amz-Content-Sha256")
			return r
		},
		"junk payload hash": func() *http.Request {
			r := signCellS3(t, id, "GET", "/bkt/k", now, nil)
			r.Header.Set("X-Amz-Content-Sha256", "not-a-hash")
			return r
		},
		"signed header omitted from the request": func() *http.Request {
			r := signCellS3(t, id, "GET", "/bkt/k", now, map[string]string{"X-Amz-Meta-A": "1"})
			r.Header.Del("X-Amz-Meta-A")
			return r
		},
		"source address is not the one the CP assigned": func() *http.Request {
			r := signCellS3(t, id, "GET", "/bkt/k", now, nil)
			r.RemoteAddr = "10.42.0.99:41000"
			return r
		},
		"no authorization at all": func() *http.Request {
			r := httptest.NewRequest("GET", "/bkt/k", nil)
			r.RemoteAddr = "10.42.0.5:41000"
			return r
		},
	}
	for name, build := range cases {
		got, err := authenticateCellS3(build(), cellS3TestRegion, now)
		if err == nil {
			t.Fatalf("%s: ACCEPTED (resolved %v)", name, got)
		}
		// Every rejection must be indistinguishable, or the gateway is an oracle
		// for which sandboxes and which keys exist.
		if err.Error() != cellS3AuthError.Error() {
			t.Fatalf("%s: leaked a distinguishable reason %q", name, err)
		}
	}
}

// A guest whose CP-assigned address is unknown to the gateway (tests only) must
// not accidentally disable the source check for everyone else.
func TestCellS3SourceBindingIsPerIdentity(t *testing.T) {
	resetCellS3(t)
	bound := mustMintCellS3(t, "sbx_A", "org_1", "10.42.0.5")
	unbound := mustMintCellS3(t, "sbx_B", "org_2", "")
	now := time.Now().UTC()

	r := signCellS3(t, bound, "GET", "/bkt/k", now, nil)
	r.RemoteAddr = "10.42.0.77:1"
	if _, err := authenticateCellS3(r, cellS3TestRegion, now); err == nil {
		t.Fatal("a bound identity accepted a foreign source address")
	}
	r2 := signCellS3(t, unbound, "GET", "/bkt/k", now, nil)
	r2.RemoteAddr = "10.42.0.77:1"
	if _, err := authenticateCellS3(r2, cellS3TestRegion, now); err != nil {
		t.Fatalf("an unbound identity must not be affected by another's binding: %v", err)
	}
}

func TestCellS3SourceIPStripsThePort(t *testing.T) {
	for addr, want := range map[string]string{
		"10.42.0.5:41000": "10.42.0.5",
		"[fd00::1]:41000": "fd00::1",
		"10.42.0.5":       "10.42.0.5",
	} {
		r := httptest.NewRequest("GET", "/", nil)
		r.RemoteAddr = addr
		if got := cellS3SourceIP(r); got != want {
			t.Fatalf("%q -> %q, want %q", addr, got, want)
		}
	}
}

// ── concurrency ─────────────────────────────────────────────────────────────

// The gateway serves every cell on the host from one registry, while spawn and
// teardown mutate it. CI runs `go test -race`, but the race detector only sees
// what a test actually runs concurrently — and every other test in this file is
// single-goroutine, so the shared state has never been exercised.
//
// The specific worry: lookupCellS3Identity returns a POINTER under RLock, and
// the caller then reads fields from it after the lock is gone, while
// bindCellS3IdentityIP writes one of those fields under the write lock.
func TestCellS3RegistryUnderConcurrentUse(t *testing.T) {
	resetCellS3(t)
	const n = 24
	ids := make([]*cellS3Identity, 0, n)
	for i := 0; i < n; i++ {
		id, err := mintCellS3Identity(fmt.Sprintf("sbx_%02d", i), fmt.Sprintf("org_%02d", i%4), testCellWorker, "")
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, id)
	}

	var wg sync.WaitGroup
	stop := make(chan struct{})
	now := time.Now().UTC()

	// Readers: the request path, authenticating continuously.
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(k int) {
			defer wg.Done()
			for {
				select {
				case <-stop:
					return
				default:
				}
				id := ids[k%len(ids)]
				r := signCellS3(t, id, "GET", "/bkt/k", now, nil)
				r.RemoteAddr = "10.42.0.5:1"
				_, _ = authenticateCellS3(r, cellS3TestRegion, now)
				_ = lookupCellS3Identity(id.AccessKey)
			}
		}(i)
	}
	// Writers: spawn binding an address, and teardown revoking.
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func(k int) {
			defer wg.Done()
			for j := 0; j < 200; j++ {
				select {
				case <-stop:
					return
				default:
				}
				sid := fmt.Sprintf("sbx_%02d", (k*6+j)%n)
				bindCellS3IdentityIP(sid, fmt.Sprintf("10.42.0.%d", j%250+1))
				if j%17 == 0 {
					releaseCellS3Identity(sid)
					_, _ = mintCellS3Identity(sid, fmt.Sprintf("org_%02d", (k*6+j)%4), testCellWorker, "")
				}
			}
		}(i)
	}
	time.Sleep(150 * time.Millisecond)
	close(stop)
	wg.Wait()

	// Whatever survived must still be internally consistent: the two indexes
	// cannot disagree, or a released credential keeps resolving.
	cellS3Mu.RLock()
	defer cellS3Mu.RUnlock()
	for ak, id := range cellS3ByAccessKey {
		if id.AccessKey != ak {
			t.Fatalf("access-key index points at %q under key %q", id.AccessKey, ak)
		}
		if other, ok := cellS3BySandbox[id.SandboxID]; !ok || other.AccessKey != id.AccessKey {
			t.Fatalf("the two indexes disagree about %s", id.SandboxID)
		}
	}
	for sid, id := range cellS3BySandbox {
		if id.SandboxID != sid {
			t.Fatalf("sandbox index points at %q under key %q", id.SandboxID, sid)
		}
		if other, ok := cellS3ByAccessKey[id.AccessKey]; !ok || other.SandboxID != id.SandboxID {
			t.Fatalf("a live identity is missing from the access-key index: %s", sid)
		}
	}
}

// ── the fence, fuzzed ───────────────────────────────────────────────────────

// cellS3ScopeKey is the security boundary of this whole design, and every test
// above hands it a key I thought of. This states the invariant instead and lets
// the fuzzer look for the ones I did not.
//
//	for ANY input: either it is refused, or it lands under this org's prefix.
//
// There is no third outcome. A key that is accepted and lands elsewhere is a
// cross-tenant read.
func FuzzCellS3ScopeKeyNeverEscapes(f *testing.F) {
	for _, seed := range []string{
		"deploy/current.json", gk("deploy/current.json"), "workers/" + testCellWorker, "workers/" + testCellWorker + "x/k",
		"workers/" + testCellWorker + "/../other/k", "workers/other/k",
		"", "/", "..", "../x", "a/../../b", "a//b", "a/./b",
		"..bar", "a\x00b", "%2e%2e/x", "....//x", "./../.", "\\..\\x", "a/..%2f..%2fb",
		"日本/../x", "a/⁄../b", "//////", "a/../", ".../..",
	} {
		f.Add(seed)
	}
	f.Fuzz(func(t *testing.T, raw string) {
		org := tf("org_1")
		prefix := cellS3Prefix(org)
		got, err := cellS3ScopeKey(org, raw)
		if err != nil {
			return // refused is always an acceptable answer
		}
		if !strings.HasPrefix(got, prefix) {
			t.Fatalf("ESCAPED: %q -> %q, which is not under %q", raw, got, prefix)
		}
		// Accepted and prefixed is not enough on its own: a `..` surviving into
		// the result would be resolved by something downstream and escape there
		// instead. The provider does not normalise S3 keys, but a proxy, a cache
		// or a filesystem-backed store might.
		for _, seg := range strings.Split(got, "/") {
			if seg == ".." {
				t.Fatalf("a `..` SEGMENT survived: %q -> %q", raw, got)
			}
		}
		if strings.ContainsRune(got, 0) {
			t.Fatalf("a NUL survived: %q -> %q", raw, got)
		}
		// And the return direction must undo exactly what the forward one did,
		// or a listing hands the guest a key it cannot then fetch.
		back, ok := cellS3UnscopeKey(org, got)
		if !ok {
			t.Fatalf("scoped key does not unscope: %q -> %q", raw, got)
		}
		if again, err2 := cellS3ScopeKey(org, back); err2 != nil || again != got {
			t.Fatalf("round trip is not stable: %q -> %q -> %q -> %q (%v)", raw, got, back, again, err2)
		}
	})
}

// The org id is interpolated straight into the prefix, and every test above
// passes a well-formed one. It comes from the sandbox row rather than the guest,
// so this is defence in depth — but the cost of getting it wrong is that the
// fence has no fence, and the cost of checking is nothing.
func TestCellS3PrefixRefusesAnOrgIdThatCouldEscape(t *testing.T) {
	for _, bad := range []string{
		"", "..", "a/../b", "a/b", "/leading", "trailing/", "a\x00b", ".", "..a/../..",
	} {
		if _, err := cellS3ScopeKey(tf(bad), gk("k")); err == nil {
			t.Fatalf("org id %q was accepted — the prefix it builds is not a fence", bad)
		}
	}
	for _, ok := range []string{"org_1", "org_01KZP370WDB8DGYNAQM1B875VR", "o", "A-b_9"} {
		if _, err := cellS3ScopeKey(tf(ok), gk("k")); err != nil {
			t.Fatalf("legitimate org id %q was refused: %v", ok, err)
		}
	}
}

// ── surviving a restart ─────────────────────────────────────────────────────

// THE BUG THIS EXISTS FOR: the registry is in memory and the agent restarts on
// every deploy, while the guests holding its credentials do not restart with it.
//
// Before the credential was derived, a restart meant every RUNNING cell on the
// host held an access key the gateway no longer recognised — a permanent 403 on
// every storage request, for the life of the sandbox. Replication stops while
// the cell keeps serving reads from memory and reporting healthy, which is the
// worst shape a failure can have.
func TestACredentialSurvivesAnAgentRestart(t *testing.T) {
	resetCellS3(t)
	dir := t.TempDir()
	old := cellS3HostSecretPath
	cellS3HostSecretPath = filepath.Join(dir, "secret")
	cellS3SecretMu.Lock()
	cellS3SecretOnce = nil
	cellS3SecretMu.Unlock()
	t.Cleanup(func() {
		cellS3HostSecretPath = old
		cellS3SecretMu.Lock()
		cellS3SecretOnce = nil
		cellS3SecretMu.Unlock()
	})

	before, err := mintCellS3Identity("sbx_A", "org_1", testCellWorker, "10.42.0.5")
	if err != nil {
		t.Fatal(err)
	}

	// THE RESTART: the process dies, the maps go with it, the guest does not.
	cellS3Mu.Lock()
	cellS3ByAccessKey = map[string]*cellS3Identity{}
	cellS3BySandbox = map[string]*cellS3Identity{}
	cellS3Mu.Unlock()
	cellS3SecretMu.Lock()
	cellS3SecretOnce = nil // re-read from disk, as a fresh process would
	cellS3SecretMu.Unlock()

	if lookupCellS3Identity(before.AccessKey) != nil {
		t.Fatal("the restart did not actually clear the registry")
	}

	after, err := mintCellS3Identity("sbx_A", "org_1", testCellWorker, "10.42.0.5")
	if err != nil {
		t.Fatal(err)
	}
	if after.AccessKey != before.AccessKey || after.SecretKey != before.SecretKey {
		t.Fatalf("the guest's credential changed across a restart:\n  before %s\n  after  %s\n"+
			"every running cell on this host would 403 forever", before.AccessKey, after.AccessKey)
	}
	// And the guest's still-signed requests authenticate again.
	now := time.Now().UTC()
	if _, err := authenticateCellS3(signCellS3(t, before, "GET", "/bkt/k", now, nil), cellS3TestRegion, now); err != nil {
		t.Fatalf("a credential issued before the restart no longer authenticates: %v", err)
	}
}

func TestDerivedCredentialsAreDistinctPerSandboxAndPerHost(t *testing.T) {
	resetCellS3(t)
	dir := t.TempDir()
	old := cellS3HostSecretPath
	t.Cleanup(func() {
		cellS3HostSecretPath = old
		cellS3SecretMu.Lock()
		cellS3SecretOnce = nil
		cellS3SecretMu.Unlock()
	})
	useSecret := func(name string) {
		cellS3HostSecretPath = filepath.Join(dir, name)
		cellS3SecretMu.Lock()
		cellS3SecretOnce = nil
		cellS3SecretMu.Unlock()
	}

	useSecret("hostA")
	a1, _, _ := deriveCellS3Credential("sbx_A")
	b1, _, _ := deriveCellS3Credential("sbx_B")
	if a1 == b1 {
		t.Fatal("two sandboxes on one host derived the same access key")
	}
	// Same host, same sandbox: stable. That is the whole point.
	a2, _, _ := deriveCellS3Credential("sbx_A")
	if a1 != a2 {
		t.Fatal("derivation is not stable for one sandbox on one host")
	}

	// A DIFFERENT host must derive a different credential for the same sandbox
	// id, or one host's secret leaking would mint credentials on every other.
	useSecret("hostB")
	a3, _, _ := deriveCellS3Credential("sbx_A")
	if a3 == a1 {
		t.Fatal("two hosts derived the same credential — one host's secret would mint the fleet's")
	}
}

// Revocation must still be immediate. Derivation decides what a key IS, not
// whether the gateway accepts it: only membership of the live map does that.
func TestDerivationDoesNotWeakenRevocation(t *testing.T) {
	resetCellS3(t)
	dir := t.TempDir()
	old := cellS3HostSecretPath
	cellS3HostSecretPath = filepath.Join(dir, "secret")
	cellS3SecretMu.Lock()
	cellS3SecretOnce = nil
	cellS3SecretMu.Unlock()
	t.Cleanup(func() {
		cellS3HostSecretPath = old
		cellS3SecretMu.Lock()
		cellS3SecretOnce = nil
		cellS3SecretMu.Unlock()
	})

	id := mustMintCellS3(t, "sbx_A", "org_1", "10.42.0.5")
	releaseCellS3Identity("sbx_A")
	if lookupCellS3Identity(id.AccessKey) != nil {
		t.Fatal("a released credential still resolves")
	}
	now := time.Now().UTC()
	if _, err := authenticateCellS3(signCellS3(t, id, "GET", "/bkt/k", now, nil), cellS3TestRegion, now); err == nil {
		t.Fatal("a released credential still authenticates — derivation must not imply acceptance")
	}
}

// mustMintCellS3 exists so a failed mint reports ITSELF.
//
// Tests used `id, _ := mintCellS3Identity(...)`. When minting started deriving
// from a host secret it acquired a filesystem dependency, and on a machine that
// could not write the secret every one of those handed back a nil identity that
// the next line dereferenced. What CI showed was
//
//	panic: runtime error: invalid memory address or nil pointer dereference
//
// inside signCellS3 — pointing at the signer, several frames from the cause.
// Now it says "cell s3: secret dir: permission denied", at the line that asked.
func mustMintCellS3(t *testing.T, sandboxID, orgID, guestIP string) *cellS3Identity {
	t.Helper()
	id, err := mintCellS3Identity(sandboxID, orgID, testCellWorker, guestIP)
	if err != nil {
		t.Fatalf("mint %s: %v", sandboxID, err)
	}
	return id
}

// Credentials are DERIVED: HMAC(host secret, sandbox id). That is what lets
// them survive an agent restart without storing a secret per sandbox. It also
// makes the host secret the single point of failure for every cell on the box,
// and losing it is SILENT everywhere else:
//
//   - a guest reads AWS_* once at startup and never refreshes (celld logs
//     "Using Static credential provider"), so it keeps presenting the old key;
//   - the gateway answers every rejection identically, on purpose, so nothing
//     in the response says why;
//   - replication simply stops, which looks like celld being slow.
//
// So the only place the real cause can surface is a log at recovery, and the
// only thing that can raise it is knowing the secret was MINTED this boot
// rather than read. That is what cellS3SecretWasGenerated exists for.
func TestHostSecretLossIsDetectable(t *testing.T) {
	resetCellS3(t)

	// First boot: nothing on disk, so the secret is minted.
	guestHeld := mustMintCellS3(t, "sbx_A", "org_1", "10.42.0.5")
	if !cellS3SecretWasGenerated() {
		t.Fatal("the secret was minted and the flag says otherwise — recovery has no way to raise the alarm")
	}

	// Ordinary agent restart: the file is still there, so it is READ, and the
	// derived credentials must come back identical. This is the property the
	// whole derived-credential design exists for.
	cellS3SecretMu.Lock()
	cellS3SecretOnce, cellS3SecretGenerated = nil, false
	cellS3SecretMu.Unlock()

	_, again, err := deriveCellS3Credential("sbx_A")
	if err != nil {
		t.Fatal(err)
	}
	if again != guestHeld.SecretKey {
		t.Fatal("a plain restart changed a credential the guest still holds")
	}
	if cellS3SecretWasGenerated() {
		t.Fatal("reading an existing secret was reported as generating one — recovery would cry wolf on every restart")
	}

	// Now the incident: the secret is gone (a restore from an image, a wiped
	// /var/platinum, a crash before the bytes reached the platter).
	if err := os.Remove(cellS3HostSecretPath); err != nil {
		t.Fatal(err)
	}
	cellS3SecretMu.Lock()
	cellS3SecretOnce, cellS3SecretGenerated = nil, false
	cellS3SecretMu.Unlock()

	_, orphaned, err := deriveCellS3Credential("sbx_A")
	if err != nil {
		t.Fatal(err)
	}
	if orphaned == guestHeld.SecretKey {
		t.Skip("secret survived removal; nothing to detect")
	}
	if !cellS3SecretWasGenerated() {
		t.Fatalf("the secret was regenerated and every running cell's credential is now underivable "+
			"(guest holds %s, host would now derive a different one) — and nothing can tell, so the "+
			"incident surfaces only as replication quietly stopping", guestHeld.AccessKey)
	}
}

// The secret must be on the platter before the rename that publishes it. See
// cellS3HostSecret: rename orders nothing on its own.
func TestHostSecretIsWrittenDurably(t *testing.T) {
	resetCellS3(t)
	mustMintCellS3(t, "sbx_A", "org_1", "10.42.0.5")

	st, err := os.Stat(cellS3HostSecretPath)
	if err != nil {
		t.Fatalf("no secret on disk after a mint: %v", err)
	}
	if st.Size() < 32 {
		t.Fatalf("secret is %d bytes; anything under 32 is regenerated on next boot, silently changing every credential", st.Size())
	}
	if m := st.Mode().Perm(); m != 0o600 {
		t.Fatalf("secret mode is %o — it is the root of every credential on the host", m)
	}
	// The temp file must not be left behind naming the same bytes.
	if _, err := os.Stat(cellS3HostSecretPath + ".tmp"); err == nil {
		t.Fatal("the pre-rename temp copy of the host secret was left on disk")
	}
}

// The source binding is what makes a leaked cell credential useless off-box:
// CREDENTIALS.md — "Bound to the address the CP assigned ... so a leaked key
// only works from the guest it leaked from."
//
// A STOP breaks that. Stopping releases the sandbox's address back into the
// allocator (pause_ipreclaim_test.go: "A stop releases the sandbox's address
// back into the pool, so while the box is stopped allocIP can hand 10.42.X.Y to
// a brand-new sandbox"), while the cell's identity stayed registered with
// GuestIP still naming it. Whoever inherited the address inherited the binding.
//
// Exploiting it needs a prior leak — which is precisely the situation the
// binding exists to contain, so leaving it is a defence that lapses exactly
// when it is meant to hold. releaseCellS3Identity's own comment states the
// rule: "guest addresses are recycled, so anything keyed to one has to die with
// it." It was wired only to sandbox.delete.
//
// Asserted at source level, the way the delete-path revocation next door is:
// the ordering relative to the stop is the property, and it cannot be observed
// by calling the handler.
func TestStoppingACellReleasesItsAddressBinding(t *testing.T) {
	src, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	stopCase := strings.Index(string(src), `case "sandbox.stop":`)
	if stopCase < 0 {
		t.Fatal("sandbox.stop handler not found")
	}
	block := string(src)[stopCase:]
	if end := strings.Index(block, "\n\tcase \""); end > 0 {
		block = block[:end]
	}
	if !strings.Contains(block, "releaseCellS3Identity(p.SandboxID)") {
		t.Fatal("sandbox.stop must release this sandbox's address binding: the stop hands its " +
			"address back to allocIP, and a registered identity still naming that address means a " +
			"leaked credential works from whoever inherits it")
	}
	// AFTER the stop succeeds. prepareCellStorage re-mints on sandbox.start and
	// nowhere else, so releasing before a stop that then FAILED would leave a
	// running cell with no storage identity — the opposite of zeroizeSandbox,
	// which fails closed early because a running box regains its lease on the
	// next reconcile tick.
	zero := strings.Index(block, `zeroizeSandbox(p.SandboxID, "sandbox.stop")`)
	rel := strings.Index(block, "releaseCellS3Identity(p.SandboxID)")
	if zero < 0 || rel < zero {
		t.Fatalf("release must come after the stop attempt, not before it (zeroize=%d release=%d)", zero, rel)
	}
}
