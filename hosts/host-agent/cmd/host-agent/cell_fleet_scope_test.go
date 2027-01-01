package main

// The fleet is the boundary, not the org.
//
// celld's own security model (docs/security.md at v0.6.2): "One fleet runs one
// application", and the fleet bucket "is the root of authority. It stores the
// deployments, the cell state, the ownership and node leases, and the shared
// peer-authentication secret. A holder of the bucket credentials controls the
// fleet. Give each credential access to one fleet bucket only."
//
// Until this file, every cell's credential reached its whole ORG: any Worker's
// cell could read a sibling Worker's Durable Objects, rewrite its
// deploy/current.json (code execution in that fleet on its next boot), and read
// fleet/peer-auth.json, the HMAC its nodes authenticate each other with. These
// tests pin the folder as the fence from every direction a key can travel.

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// testCellWorker is the Worker every gateway test's identity belongs to.
const testCellWorker = "w"

// tf is the test fleet for an org.
func tf(org string) cellS3Fleet { return cellS3Fleet{Org: org, Worker: testCellWorker} }

// gk is a key as a guest in the test fleet spells it: from its bucket root,
// which is the Worker's folder (CELLD_BUCKET = s3://<bucket>/workers/<name>).
func gk(k string) string { return "workers/" + testCellWorker + "/" + k }

// Every key a sibling Worker's fleet is built from, spelled the ways a hostile
// guest in another Worker of the SAME org would try.
func TestCellS3FenceRefusesASiblingWorkersFleet(t *testing.T) {
	pi := cellS3Fleet{Org: "org_1", Worker: "pi"}
	for _, raw := range []string{
		"workers/pi-agent/fleet/peer-auth.json", // a sibling whose name EXTENDS ours
		"workers/pi-agent/deploy/current.json",
		"workers/other/cells/do/abc.ltx",
		"workers/pi/../pi-agent/deploy/current.json", // traversal out of our own folder
		"deploy/current.json",                        // the org root's own fleet
		"fleet/peer-auth.json",
		"workers/pi",  // our folder's NAME, not a key inside it
		"workers/pi/", // nor its bare directory
		"workers",
		"",
		"orgs/org_1/workers/pi-agent/deploy/current.json", // the host's spelling
	} {
		if got, err := cellS3ScopeKey(pi, raw); err == nil {
			t.Errorf("pi's identity reached %q as %q", raw, got)
		}
	}
	got, err := cellS3ScopeKey(pi, "workers/pi/deploy/current.json")
	if err != nil || got != "orgs/org_1/workers/pi/deploy/current.json" {
		t.Fatalf("its own deploy must still be reachable: %q %v", got, err)
	}
}

// A LIST prefix is not a key: it may stop mid-segment. `workers/pi` matches
// `workers/pi-agent/` as well as `workers/pi/`, so forwarding it as asked would
// enumerate the sibling. An ancestor of the folder gets exactly the folder.
func TestCellS3ListPrefixNeverWidensPastTheFleet(t *testing.T) {
	pi := cellS3Fleet{Org: "org_1", Worker: "pi"}
	fence := "orgs/org_1/workers/pi/"
	for _, raw := range []string{"", "w", "workers", "workers/", "workers/p", "workers/pi", "/workers//pi"} {
		got, err := cellS3CleanPrefixArg(pi, raw)
		if err != nil || got != fence {
			t.Errorf("ancestor prefix %q must clamp to the fleet folder, got %q (%v)", raw, got, err)
		}
	}
	for _, raw := range []string{"workers/pi-", "workers/pi-agent/", "workers/other", "deploy/", "fleet/peer-auth.json", "workers/pi/../pi-agent/"} {
		if got, err := cellS3CleanPrefixArg(pi, raw); err == nil {
			t.Errorf("prefix %q reached outside the fleet as %q", raw, got)
		}
	}
	got, err := cellS3CleanPrefixArg(pi, "workers/pi/cells/2026-1")
	if err != nil || got != fence+"cells/2026-1" {
		t.Fatalf("a prefix inside the folder keeps its partial segment: %q %v", got, err)
	}
}

// The listing direction. A provider that returned a sibling's key (because the
// forward path failed) must abort the response, not hand it over.
func TestCellS3ListingWithASiblingsKeyIsRefused(t *testing.T) {
	pi := cellS3Fleet{Org: "org_1", Worker: "pi"}
	for _, body := range []string{
		`<ListBucketResult><Contents><Key>orgs/org_1/workers/pi-agent/deploy/current.json</Key></Contents></ListBucketResult>`,
		`<ListBucketResult><CommonPrefixes><Prefix>orgs/org_1/workers/other/</Prefix></CommonPrefixes></ListBucketResult>`,
		`<ListBucketResult><Contents><Key>orgs/org_1/deploy/current.json</Key></Contents></ListBucketResult>`,
	} {
		if out, err := rewriteCellS3XMLKeys([]byte(body), pi); err == nil {
			t.Errorf("a sibling's key was translated for the guest: %s", out)
		}
	}
	out, err := rewriteCellS3XMLKeys([]byte(`<ListBucketResult><Contents><Key>orgs/org_1/workers/pi/cells/a</Key></Contents></ListBucketResult>`), pi)
	if err != nil || !strings.Contains(string(out), "<Key>workers/pi/cells/a</Key>") {
		t.Fatalf("its own key must come back in the guest's spelling: %s %v", out, err)
	}
}

// Embedded keys (an error's <Resource>, a Location header) are unscoped by
// substring. Stripping only the org root would turn a sibling's
// `orgs/org_1/workers/other/k` into `workers/other/k` — past the `orgs/`
// backstop, still naming the neighbour. Only the fleet's own fence is replaced.
func TestCellS3EmbeddedUnscopeLeavesASiblingForTheBackstop(t *testing.T) {
	pi := cellS3Fleet{Org: "org_1", Worker: "pi"}
	own := cellS3UnscopeEmbedded(pi, "/bkt/orgs/org_1/workers/pi/cells/a")
	if own != "/bkt/workers/pi/cells/a" {
		t.Fatalf("own resource: %q", own)
	}
	sib := cellS3UnscopeEmbedded(pi, "/bkt/orgs/org_1/workers/other/cells/a")
	if !cellS3LeaksScopedPrefix(sib) {
		t.Fatalf("a sibling's resource came out as %q, which the backstop no longer sees", sib)
	}
}

// DeleteObjects carries its keys in the body. A sibling's key there is refused
// whole, exactly as it is in the path.
func TestCellS3DeleteBodyRefusesASiblingsKey(t *testing.T) {
	pi := cellS3Fleet{Org: "org_1", Worker: "pi"}
	body := `<Delete><Object><Key>workers/pi/cells/a</Key></Object><Object><Key>workers/pi-agent/deploy/current.json</Key></Object></Delete>`
	if out, err := scopeCellS3DeleteBody([]byte(body), pi); err == nil {
		t.Fatalf("a delete naming a sibling's deploy was forwarded: %s", out)
	}
}

// End to end through the real handler: two Workers of ONE org on one host. The
// second's guest, holding a valid credential of its own, asks for the first's
// peer-auth secret and its deploy pointer. The provider must never be asked.
func TestCellS3GatewayIsolatesTwoWorkersOfOneOrg(t *testing.T) {
	resetCellS3(t)
	var mu sync.Mutex
	var hits []string
	fp := newFakeProvider(t)
	fp.respond = func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		hits = append(hits, r.URL.Path+"?"+r.URL.RawQuery)
		mu.Unlock()
		w.Header().Set("Content-Type", "application/xml")
		_, _ = w.Write([]byte(`<ListBucketResult><Prefix>orgs/org_1/workers/scratch/</Prefix></ListBucketResult>`))
	}
	g := newTestCellGateway(t, fp)

	evil, err := mintCellS3Identity("sbx_EVIL", "org_1", "scratch", "10.42.0.5")
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	for _, target := range []string{
		"/bkt/workers/shop/fleet/peer-auth.json",
		"/bkt/workers/shop/deploy/current.json",
		"/bkt/workers/scratch/../shop/deploy/current.json",
		"/bkt/deploy/current.json",
		"/bkt?list-type=2&prefix=workers/",
		"/bkt?list-type=2&prefix=workers/shop/",
		"/bkt?list-type=2&start-after=workers/shop/a",
	} {
		w := httptest.NewRecorder()
		g.ServeHTTP(w, signCellS3(t, evil, http.MethodGet, target, now, nil))
		if strings.Contains(target, "prefix=workers/&") || strings.HasSuffix(target, "prefix=workers/") {
			// An ancestor of its own folder: answered, but only with its own folder.
			if w.Code != http.StatusOK {
				t.Errorf("%s: ancestor listing answered %d", target, w.Code)
			}
			continue
		}
		if w.Code != http.StatusForbidden {
			t.Errorf("%s: answered %d, want 403", target, w.Code)
		}
	}
	for _, h := range hits {
		if !strings.Contains(h, "orgs/org_1/workers/scratch/") && !strings.Contains(h, "orgs%2Forg_1%2Fworkers%2Fscratch%2F") {
			t.Errorf("the provider was asked for something outside the caller's fleet: %s", h)
		}
	}
	if len(hits) != 1 {
		t.Errorf("exactly the one ancestor listing should reach the provider, got %d: %v", len(hits), hits)
	}
}

// No worker, no identity: the org root holds every Worker's folder.
func TestMintRefusesAWorkerlessCell(t *testing.T) {
	resetCellS3(t)
	withCellRecoveryHost(t)
	if _, err := mintCellS3Identity("sbx_A", "org_1", "", "10.42.0.5"); err == nil {
		t.Fatal("a worker-less identity could only be scoped to the org root, which is every fleet in the org")
	}
	if _, err := prepareCellStorage("sbx_A", "org_1", ""); err == nil || !strings.Contains(err.Error(), "worker") {
		t.Fatalf("prepare must refuse a worker-less cell by name, got %v", err)
	}
}

// withCellRecoveryHost is the host a recovery or prepare test needs: a scratch
// data root and host secret, a provider credential so the gateway can come up,
// the gateway on loopback, and nft stubbed.
func withCellRecoveryHost(t *testing.T) {
	t.Helper()
	dir := t.TempDir()
	oldRoot, oldSecret, oldAddr := dataRoot, cellS3HostSecretPath, cellS3ListenAddr
	dataRoot = dir
	cellS3HostSecretPath = filepath.Join(dir, "host-secret")
	cellS3ListenAddr = "127.0.0.1:0"
	cellS3SecretMu.Lock()
	cellS3SecretOnce = nil
	cellS3SecretMu.Unlock()
	r := newRecorder()
	r.install(t)
	t.Cleanup(func() {
		dataRoot, cellS3HostSecretPath, cellS3ListenAddr = oldRoot, oldSecret, oldAddr
		cellS3SecretMu.Lock()
		cellS3SecretOnce = nil
		cellS3SecretMu.Unlock()
		cellS3StartMu.Lock()
		if cellS3Server != nil {
			_ = cellS3Server.Close()
			cellS3Server = nil
		}
		cellS3StartMu.Unlock()
	})
	for k, v := range map[string]string{
		"PT_S3_ENDPOINT": "https://s3.example.invalid", "PT_S3_REGION": "fr-par",
		"PT_S3_BUCKET": "bkt", "PT_S3_ACCESS_KEY": "ak", "PT_S3_SECRET_KEY": "sk",
	} {
		t.Setenv(k, v)
	}
}

// useFleetMarkerRoot points dataRoot at a scratch tree for a marker test.
func useFleetMarkerRoot(t *testing.T) string {
	t.Helper()
	old := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = old })
	return dataRoot
}

// The record recovery re-mints from must not be writable by the VM it
// describes. The per-VM uid allocator lchowns the whole jail to that VM's
// cloud-hypervisor uid, so the record cannot live in the jail.
func TestCellFleetMarkerLivesOutsideTheJail(t *testing.T) {
	root := useFleetMarkerRoot(t)
	if err := writeCellFleetMarker("sbx_M", cellS3Fleet{Org: "org_1", Worker: "shop"}); err != nil {
		t.Fatal(err)
	}
	p, err := cellFleetMarkerPath("sbx_M")
	if err != nil {
		t.Fatal(err)
	}
	jail := jailDirFor("sbx_M")
	if strings.HasPrefix(p, jail+string(filepath.Separator)) {
		t.Fatalf("marker %s is inside the jail %s, which the VM's own uid owns", p, jail)
	}
	if !strings.HasPrefix(p, root) {
		t.Fatalf("marker %s is not under the data root %s", p, root)
	}
	fi, err := os.Stat(filepath.Dir(p))
	if err != nil {
		t.Fatal(err)
	}
	if fi.Mode().Perm() != 0o700 {
		t.Fatalf("marker dir is %v, want 0700", fi.Mode().Perm())
	}
	if fi, err := os.Stat(p); err != nil || fi.Mode().Perm() != 0o600 {
		t.Fatalf("marker file mode: %v %v", fi, err)
	}
	f, err := readCellFleetMarker("sbx_M")
	if err != nil || f != (cellS3Fleet{Org: "org_1", Worker: "shop"}) {
		t.Fatalf("round trip: %+v %v", f, err)
	}
	releaseCellS3Identity("sbx_M")
	if _, err := os.Stat(p); !os.IsNotExist(err) {
		t.Fatalf("release must take the marker with the credential, stat: %v", err)
	}
}

// A marker that does not name a valid fleet is refused, never guessed at — in
// particular one with the worker missing, which is the org-wide scope.
func TestReadCellFleetMarkerRefusesAnythingButAValidFleet(t *testing.T) {
	useFleetMarkerRoot(t)
	p, err := cellFleetMarkerPath("sbx_BAD")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		t.Fatal(err)
	}
	for _, body := range []string{
		`{"org":"org_1"}`,
		`{"org":"org_1","worker":""}`,
		`{"org":"org_1","worker":"../shop"}`,
		`{"org":"../org_2","worker":"shop"}`,
		`{"org":"org_1","worker":"shop","prefix":"orgs/"}`,
		`org_1`,
		``,
	} {
		if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		if f, err := readCellFleetMarker("sbx_BAD"); err == nil {
			t.Errorf("marker %q was accepted as %+v", body, f)
		}
	}
	if _, err := cellFleetMarkerPath("../sbx"); err == nil {
		t.Fatal("a sandbox id that is not one plain segment must not name a marker file")
	}
}

// After a restart: a cell with a fleet marker gets its credential back, scoped
// to its fleet. A cell an older agent spawned — org-only marker, in the jail —
// stays closed: the worker was never recorded, and the org came from a file its
// VMM could rewrite. Markers of sandboxes that are not running are removed.
func TestRecoveryReMintsFromTheFleetMarkerOnly(t *testing.T) {
	resetCellS3(t)
	withCellRecoveryHost(t)
	setVMsByID(t, map[string]*vmEntry{
		"sbx_NEW": {tapName: "pt-tap-7", ip: "10.42.0.7"},
		"sbx_OLD": {tapName: "pt-tap-8", ip: "10.42.0.8"},
	})

	if err := writeCellFleetMarker("sbx_NEW", cellS3Fleet{Org: "org_1", Worker: "shop"}); err != nil {
		t.Fatal(err)
	}
	if err := writeCellFleetMarker("sbx_GONE", cellS3Fleet{Org: "org_1", Worker: "shop"}); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(jailDirFor("sbx_OLD"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(legacyCellOrgMarkerPath("sbx_OLD"), []byte("org_1"), 0o600); err != nil {
		t.Fatal(err)
	}

	recoverCellS3Identities()

	cellS3Mu.RLock()
	got, okNew := cellS3BySandbox["sbx_NEW"]
	_, okOld := cellS3BySandbox["sbx_OLD"]
	cellS3Mu.RUnlock()
	if !okNew || got.OrgID != "org_1" || got.Worker != "shop" || got.GuestIP != "10.42.0.7" {
		t.Fatalf("the fleet-marked cell was not restored to its fleet: %+v", got)
	}
	if okOld {
		t.Fatal("a cell with only a legacy org marker was re-minted — that scope is the whole org, from a VM-writable file")
	}
	if p, _ := cellFleetMarkerPath("sbx_GONE"); fileExists(p) {
		t.Fatal("the marker of a sandbox that is not running survived recovery")
	}
}

// The guest's bucket and the gateway's fence are built from the same identity,
// so they cannot disagree.
func TestCellGuestBucketIsTheFleetFolder(t *testing.T) {
	id := &cellS3Identity{SandboxID: "sbx_1", OrgID: "org_1", Worker: "pi-agent", AccessKey: "PTCELLx", SecretKey: "s"}
	env := cellS3GuestEnv(id, cellS3Config{Bucket: "bkt", Region: "fr-par"})
	if env["CELLD_BUCKET"] != "s3://bkt/workers/pi-agent" {
		t.Fatalf("CELLD_BUCKET = %q", env["CELLD_BUCKET"])
	}
	// Every key celld derives from that bucket URL is inside the fence.
	key := strings.TrimPrefix(env["CELLD_BUCKET"], "s3://bkt/") + "/deploy/current.json"
	if _, err := cellS3ScopeKey(id.fleet(), key); err != nil {
		t.Fatalf("a key under the guest's own bucket is refused: %v", err)
	}
}

func fileExists(p string) bool { _, err := os.Stat(p); return err == nil }
