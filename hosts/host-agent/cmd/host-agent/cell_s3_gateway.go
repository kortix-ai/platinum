package main

// Cell storage gateway — the component that lets a cell runner replicate to
// object storage WITHOUT ever holding a credential that can reach another org.
//
// See infra/celld/CREDENTIALS.md for why this shape and not another. The short
// version: Scaleway has no STS, Platinum's Scaleway token cannot mint IAM
// applications, and the org-secrets datapath is transform-only while an S3
// request is SigV4-SIGNED — the secret IS the signing key, so there is nothing
// to substitute after the fact. A signed request can only be RE-SIGNED.
//
// So the gateway holds the provider credential, the client gets a
// locally-minted identity, and the client can therefore neither learn nor use
// the provider endpoint directly. A cell runner is in a GUEST, so this listener
// must be on the bridge address — which every guest on the host can reach.
// Loopback cannot be the boundary, so the IDENTITY is:
//
//	per-sandbox access key + secret, minted at spawn, never shared;
//	the key id resolves to a sandbox, which resolves to ONE celld FLEET —
//	its org AND its Worker, both from the sandbox row;
//	the fleet decides the prefix, and the prefix is applied here, not asked for;
//	the guest's source address must match the one the CP assigned that sandbox.
//
// A guest that has no identity gets 403 with no information. A guest that has
// one can address exactly one fleet's folder, and cannot discover that any
// other exists — not another org's, and not another Worker's in its own org.
//
// THE FLEET IS THE BOUNDARY, NOT THE ORG. celld's own security model says so
// (docs/security.md at v0.6.2, "Protect the fleet bucket"): the fleet bucket is
// the root of authority — deployments, cell state, ownership leases and the
// shared peer-auth secret — "a holder of the bucket credentials controls the
// fleet. Give each credential access to one fleet bucket only." An org-wide
// fence handed every cell the credential to every other Worker in its org:
// read its Durable Objects, overwrite its deploy/current.json (code execution
// in that fleet on its next boot), and take fleet/peer-auth.json, the HMAC its
// nodes authenticate each other with.

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base32"
	"encoding/hex"
	"fmt"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// The prefix every cell's keys land under. One segment per org, so a failed
// celld ensemble formation cannot poison another org's prefix either — see the
// operational rule in infra/celld/PEERING.md. A fleet is a folder below it
// (cellS3WorkersDir), and the folder is what the fence admits.
const cellS3OrgPrefixRoot = "orgs"

// The org-relative directory every Worker's folder lives in. The CP's
// /v1/worker-storage writes the same layout (apps/api/src/workerStorage.ts
// workerRoot), so a deploy lands exactly where the fleet reads.
const cellS3WorkersDir = "workers"

// Access keys are prefixed so a leaked one is identifiable on sight, and so a
// provider credential can never be mistaken for a gateway credential in a log.
const cellS3AccessKeyPrefix = "PTCELL"

// cellS3Identity is one sandbox's credential at this gateway. It is minted on
// the host, lives only in memory, and dies with the sandbox: there is no
// persistence, because a credential that survives its sandbox is a credential
// waiting to be inherited by whatever reuses the address.
type cellS3Identity struct {
	SandboxID string
	OrgID     string
	// Worker is the fleet inside the org: its folder is the ONLY part of the
	// bucket this credential reaches. Never empty for a minted identity.
	Worker    string
	AccessKey string
	SecretKey string
	// GuestIP binds the credential to the address the CP assigned this sandbox.
	// Anti-spoof (internal/l2iso) already guarantees a guest cannot source from
	// another guest's address, so this turns a stolen key into a key that only
	// works from the machine it was stolen from. Empty disables the check, which
	// is only ever the case in tests.
	GuestIP string
}

var (
	cellS3Mu sync.RWMutex
	// byAccessKey is the lookup the request path takes; bySandbox exists so
	// teardown can revoke without scanning.
	cellS3ByAccessKey = map[string]*cellS3Identity{}
	cellS3BySandbox   = map[string]*cellS3Identity{}
)

// mintCellS3Identity creates (or returns) this sandbox's gateway credential.
//
// Idempotent per sandbox: a re-spawn or a recovery pass must not invalidate a
// credential the guest is already using, and must not mint a second one that
// then leaks when only the first is revoked.
//
// A WORKER IS REQUIRED. Without one the only prefix left to fence is the org
// root, and the org root CONTAINS every Worker's folder — an identity scoped
// there is the cross-fleet credential this gateway exists not to issue. The CP
// has refused worker-less cells since 2026-09-05 (worker_required), and on
// 2026-11-13 prod and Dev held none, so nothing legitimate is refused here.
func mintCellS3Identity(sandboxID, orgID, worker, guestIP string) (*cellS3Identity, error) {
	if sandboxID == "" {
		return nil, fmt.Errorf("cell s3: sandbox is required")
	}
	if err := (cellS3Fleet{Org: orgID, Worker: worker}).validate(); err != nil {
		return nil, fmt.Errorf("cell s3: sandbox %s: %w", sandboxID, err)
	}
	cellS3Mu.Lock()
	defer cellS3Mu.Unlock()
	if existing, ok := cellS3BySandbox[sandboxID]; ok {
		// The fleet is not allowed to change under an existing credential. If it
		// somehow did, the prefix this key can reach would change with it — the
		// same credential, suddenly inside another Worker's folder.
		if existing.OrgID != orgID || existing.Worker != worker {
			return nil, fmt.Errorf("cell s3: sandbox %s already bound to fleet %s, refusing %s",
				sandboxID, existing.fleet(), cellS3Fleet{Org: orgID, Worker: worker})
		}
		existing.GuestIP = guestIP
		snapshot := *existing
		return &snapshot, nil
	}
	ak, sk, err := deriveCellS3Credential(sandboxID)
	if err != nil {
		return nil, err
	}
	id := &cellS3Identity{
		SandboxID: sandboxID,
		OrgID:     orgID,
		Worker:    worker,
		AccessKey: ak,
		SecretKey: sk,
		GuestIP:   guestIP,
	}
	cellS3ByAccessKey[id.AccessKey] = id
	cellS3BySandbox[sandboxID] = id
	// A snapshot here too, for the same reason as lookup: the caller keeps this
	// for the life of a spawn, and bindCellS3IdentityIP is about to mutate the
	// record it came from.
	snapshot := *id
	return &snapshot, nil
}

// releaseCellS3Identity revokes a sandbox's credential. Called from teardown for
// the same reason peer elements are withdrawn there (see l2iso.go): guest
// addresses are recycled, so anything keyed to one has to die with it.
// isCellSandbox reports whether this host minted a cell storage identity for the
// sandbox — i.e. it runs the cell runtime and its state lives in the bucket.
// stopRuntimeHints remembers the runtime the control plane named in the last
// sandbox.stop for a sandbox. The identity map below is this process's memory
// and a host-agent restart empties it while the cells keep running; without the
// hint, the next stop of such a cell would take a memory image again and the
// activated Worker version would never load (the bug #850 fixed, back after
// every agent restart).
var (
	stopRuntimeMu    sync.Mutex
	stopRuntimeHints = map[string]string{}
)

func noteStopRuntime(sandboxID, runtime string) {
	if sandboxID == "" {
		return
	}
	stopRuntimeMu.Lock()
	defer stopRuntimeMu.Unlock()
	if runtime == "" {
		delete(stopRuntimeHints, sandboxID)
		return
	}
	stopRuntimeHints[sandboxID] = runtime
}

// stopsDiskOnly reports whether this sandbox is a cell — by the storage identity
// this host minted, or by the runtime the control plane named in the stop.
func stopsDiskOnly(sandboxID string) bool {
	if isCellSandbox(sandboxID) {
		return true
	}
	stopRuntimeMu.Lock()
	defer stopRuntimeMu.Unlock()
	return cellRuntimeManagesStorage(stopRuntimeHints[sandboxID])
}

func isCellSandbox(sandboxID string) bool {
	cellS3Mu.Lock()
	defer cellS3Mu.Unlock()
	_, ok := cellS3BySandbox[sandboxID]
	return ok
}

func releaseCellS3Identity(sandboxID string) {
	if sandboxID == "" {
		return
	}
	cellS3Mu.Lock()
	if id, ok := cellS3BySandbox[sandboxID]; ok {
		delete(cellS3ByAccessKey, id.AccessKey)
		delete(cellS3BySandbox, sandboxID)
	}
	cellS3Mu.Unlock()
	// The record recovery would re-mint from goes with the credential: it lives
	// outside the jail now (cellFleetMarkerPath), so the jail's deletion no
	// longer takes it along. Every caller is a point after which this sandbox
	// has no business holding storage — a stop or a delete — and the next start
	// writes it again.
	removeCellFleetMarker(sandboxID)
}

// releaseCellS3IdentityAt is releaseCellS3Identity for as long as the credential is bound
// to guestIP, the address of a VM that has gone. A start may have minted it anew
// meanwhile, for the next one.
func releaseCellS3IdentityAt(sandboxID, guestIP string) {
	cellS3Mu.RLock()
	id, ok := cellS3BySandbox[sandboxID]
	bound := ok && guestIP != "" && id.GuestIP == guestIP
	cellS3Mu.RUnlock()
	if bound {
		releaseCellS3Identity(sandboxID)
	}
}

// lookupCellS3Identity resolves an access key id. Returns nil for unknown keys
// — the caller must answer identically for "no such key" and "wrong signature",
// or the gateway becomes an oracle for which sandboxes exist.
//
// RETURNS A SNAPSHOT, NOT THE LIVE RECORD, and that is a bug fix rather than a
// style choice. Returning the map's pointer let a caller read GuestIP after the
// lock was gone, while bindCellS3IdentityIP wrote that same field under the
// write lock — a real data race, confirmed by the detector once a test finally
// ran the two paths at the same time.
//
// The window is narrow in production (a guest authenticating while its own
// spawn binds its address) but it is on the authorisation path, and a torn
// string compare is not a failure mode worth reasoning about. Copying under the
// lock removes the sharing entirely: nothing outside this file's mutex ever
// holds a pointer into the registry.
func lookupCellS3Identity(accessKey string) *cellS3Identity {
	cellS3Mu.RLock()
	defer cellS3Mu.RUnlock()
	id, ok := cellS3ByAccessKey[accessKey]
	if !ok {
		return nil
	}
	snapshot := *id
	return &snapshot
}

// deriveCellS3Credential produces this sandbox's credential from a per-host
// secret, deterministically.
//
// IT IS DERIVED RATHER THAN RANDOM BECAUSE THE AGENT RESTARTS.
//
// The registry is in memory and dies with the process. host-agent restarts on
// every deploy — and until this, a restart left every RUNNING cell on the host
// holding a credential the gateway no longer recognised. Not a degradation: a
// permanent 403 on every storage request, for the life of the sandbox, because
// the credential was minted once at sandbox.create and never again. Replication
// stops; the cell keeps serving reads from memory and reports healthy.
//
// Deriving it means recovery needs no persisted secret and no re-issue to the
// guest: the same sandbox id yields the same credential, so a recovered node's
// existing AWS_ACCESS_KEY_ID keeps working. What is persisted is one host-wide
// secret, not per-sandbox material.
//
// Revocation is unaffected. The gateway only honours keys present in the live
// map, so releaseCellS3Identity still closes access immediately; derivation
// decides what a key IS, not whether it is accepted. Sandbox ids are ULIDs and
// are never reused, so no future sandbox can derive a past one's credential.
func deriveCellS3Credential(sandboxID string) (accessKey, secretKey string, err error) {
	secret, err := cellS3HostSecret()
	if err != nil {
		return "", "", err
	}
	mac := func(tag string) string {
		h := hmac.New(sha256.New, secret)
		h.Write([]byte(tag))
		h.Write([]byte{0})
		h.Write([]byte(sandboxID))
		return strings.TrimRight(base32.StdEncoding.EncodeToString(h.Sum(nil)), "=")
	}
	return cellS3AccessKeyPrefix + mac("ak")[:26], mac("sk")[:52], nil
}

var (
	cellS3SecretMu   sync.Mutex
	cellS3SecretOnce []byte
	// True when THIS process generated the secret instead of reading it. See
	// cellS3SecretWasGenerated.
	cellS3SecretGenerated bool
)

// cellS3HostSecretPath is where the per-host secret lives. Under the data root
// rather than /etc so it shares the lifetime of the host's other state, and
// 0600 because anything that can read it can mint every cell credential on the
// box.
var cellS3HostSecretPath = "/var/platinum/cell-s3-host-secret"

func cellS3HostSecret() ([]byte, error) {
	cellS3SecretMu.Lock()
	defer cellS3SecretMu.Unlock()
	if len(cellS3SecretOnce) > 0 {
		return cellS3SecretOnce, nil
	}
	if b, err := os.ReadFile(cellS3HostSecretPath); err == nil && len(b) >= 32 {
		cellS3SecretOnce = b
		return b, nil
	}
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return nil, fmt.Errorf("cell s3: entropy: %w", err)
	}
	if err := os.MkdirAll(filepath.Dir(cellS3HostSecretPath), 0o700); err != nil {
		return nil, fmt.Errorf("cell s3: secret dir: %w", err)
	}
	// Write-then-rename so a crash cannot leave a short file that would silently
	// change every credential on the host — and FSYNCED, because rename alone
	// orders nothing. Without the sync the rename can reach the platter while
	// the 32 bytes it points at have not, which is exactly the short file the
	// rename was there to prevent. ext4's rename heuristic usually hides this;
	// "usually" is not the property wanted from the root of every credential on
	// the host.
	tmp := cellS3HostSecretPath + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return nil, fmt.Errorf("cell s3: write secret: %w", err)
	}
	if err := fsyncFileAndParent(tmp); err != nil {
		return nil, fmt.Errorf("cell s3: sync secret: %w", err)
	}
	if err := os.Rename(tmp, cellS3HostSecretPath); err != nil {
		return nil, fmt.Errorf("cell s3: install secret: %w", err)
	}
	// Again on the final name: fsyncFileAndParent syncs the parent directory
	// too, which is what makes the RENAME itself durable.
	if err := fsyncFileAndParent(cellS3HostSecretPath); err != nil {
		return nil, fmt.Errorf("cell s3: sync secret dir: %w", err)
	}
	// Remembered so recovery can tell the difference between "this host has
	// never run a cell" and "this host has run cells and the secret they were
	// derived from is GONE". Both look identical here; only the marker scan can
	// tell them apart, and the second one is an incident.
	cellS3SecretGenerated = true
	cellS3SecretOnce = b
	return b, nil
}

// cellS3SecretWasGenerated reports whether this process MINTED the host secret
// rather than reading one that already existed.
func cellS3SecretWasGenerated() bool {
	cellS3SecretMu.Lock()
	defer cellS3SecretMu.Unlock()
	return cellS3SecretGenerated
}

// ---------------------------------------------------------------------------
// The prefix fence
// ---------------------------------------------------------------------------

// cellS3Fleet is one celld fleet: an org and a Worker in it. It is what an
// identity is scoped to, and it comes from the sandbox row, never from the guest.
type cellS3Fleet struct {
	Org    string
	Worker string
}

func (f cellS3Fleet) String() string { return f.Org + "/" + cellS3WorkersDir + "/" + f.Worker }

func (id *cellS3Identity) fleet() cellS3Fleet {
	return cellS3Fleet{Org: id.OrgID, Worker: id.Worker}
}

// validate is the precondition for building a fence from f. Both halves are
// interpolated straight into a key prefix, so a separator or a `..` in either
// would build a prefix that is not a fence at all. They come from the sandbox
// row and not from the guest, so this is defence in depth; it is here because
// the cost of checking is nothing and the cost of being wrong is the boundary.
func (f cellS3Fleet) validate() error {
	if !validCellS3OrgID(f.Org) {
		return fmt.Errorf("org id is not usable as a storage prefix")
	}
	if f.Worker == "" {
		return fmt.Errorf("no worker: a cell's storage is its Worker's folder, and the org root holds every Worker's")
	}
	if !validCellWorkerName(f.Worker) {
		return fmt.Errorf("worker name is not usable as a storage prefix")
	}
	return nil
}

// orgRoot is the namespace TRANSLATION — what the gateway adds on the way out
// and removes on the way back. It is not the fence.
func (f cellS3Fleet) orgRoot() string { return cellS3OrgPrefixRoot + "/" + f.Org + "/" }

// guestRoot is the fleet's folder as the GUEST spells it: CELLD_BUCKET is
// s3://<bucket>/workers/<name>, so every key celld sends starts with this.
func (f cellS3Fleet) guestRoot() string { return cellS3WorkersDir + "/" + f.Worker + "/" }

// cellS3Prefix is the FENCE: the one place a fleet's storage namespace is
// decided. Every key the gateway forwards is under it, every key it returns
// must be, and nothing else in the bucket is reachable — not another org's
// prefix, and not a sibling Worker's folder in the same org.
//
// Callers that build a fence from this must validate f first; cellS3ScopeKey
// and cellS3CleanPrefixArg do.
func cellS3Prefix(f cellS3Fleet) string { return f.orgRoot() + f.guestRoot() }

// validCellS3OrgID accepts exactly one path segment of the characters a
// Platinum org id is made of. Deliberately an ALLOWLIST: a denylist of
// separators has to anticipate every encoding of one, and this needs to be
// right rather than clever.
func validCellS3OrgID(orgID string) bool {
	if orgID == "" || len(orgID) > 128 {
		return false
	}
	for _, r := range orgID {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9':
		case r == '_' || r == '-':
		default:
			return false
		}
	}
	return true
}

// cellS3NormalizeKey is the one normalisation both fences share.
//
// REFUSES rather than resolves. `a/../../b` could be normalised to `b` and then
// prefixed safely, and that is what most path handling does — but "most path
// handling" is also where every traversal bug lives, because the resolver and
// the checker end up disagreeing about one encoding. An S3 key may legally
// contain a `..` segment; celld never generates one; so refusing is both correct
// for the caller and impossible to get subtly wrong.
//
// Empty segments and `.` are dropped rather than refused: `a//b` and `a/./b`
// address the same object as `a/b` at every S3 implementation, so refusing them
// would reject requests that are not attempts at anything.
func cellS3NormalizeKey(raw string) (string, error) {
	if strings.ContainsRune(raw, 0) {
		return "", fmt.Errorf("key contains NUL")
	}
	segs := strings.Split(strings.TrimPrefix(raw, "/"), "/")
	out := make([]string, 0, len(segs))
	for _, s := range segs {
		switch s {
		case "", ".":
			continue
		case "..":
			return "", fmt.Errorf("key escapes its prefix")
		default:
			out = append(out, s)
		}
	}
	return strings.Join(out, "/"), nil
}

// cellS3ScopeKey maps a key the guest asked for onto the key it is allowed to
// touch, or refuses.
//
// The guest addresses keys from its bucket root, and its bucket root is its
// fleet's folder (`workers/<name>/…`). A key that normalises to anything else —
// `deploy/current.json` at the org root, `workers/<sibling>/fleet/peer-auth.json`
// — is refused, not re-rooted: re-rooting would make a guest's typo land
// somewhere, and a refusal makes it land nowhere.
func cellS3ScopeKey(f cellS3Fleet, raw string) (string, error) {
	if err := f.validate(); err != nil {
		return "", err
	}
	key, err := cellS3NormalizeKey(raw)
	if err != nil {
		return "", err
	}
	// Strictly INSIDE the folder: the folder's own name (`workers/<name>`, no
	// trailing separator) is not under the fence prefix, so a LIST of the fleet
	// would never show it and the return path would refuse it.
	if !strings.HasPrefix(key, f.guestRoot()) || len(key) == len(f.guestRoot()) {
		return "", fmt.Errorf("key is outside the cell's fleet %s", f)
	}
	return f.orgRoot() + key, nil
}

// cellS3UnscopeKey is the return direction: a key the provider reported, with
// the org's prefix removed so the guest sees the namespace it thinks it has.
//
// A key that is NOT under the fleet's fence is a bug on the forward path, and
// it is reported as one rather than passed through — a listing that leaked a
// neighbour's key would be the exact failure this gateway exists to prevent.
func cellS3UnscopeKey(f cellS3Fleet, full string) (string, bool) {
	if f.validate() != nil || !strings.HasPrefix(full, cellS3Prefix(f)) {
		return "", false
	}
	return strings.TrimPrefix(full, f.orgRoot()), true
}

// cellS3CleanPrefixArg scopes a LIST prefix argument (and the key-valued LIST
// markers, which are whole keys and so a special case of a prefix).
//
// A prefix, unlike a key, may end in a separator and may name a partial
// segment ("logs/2026-08-2"), so the directory part is normalised and the
// partial tail kept. Then exactly one of three things is true of it:
//
//   - it is inside the fleet's folder: forwarded as asked;
//   - it is an ANCESTOR of the folder — "", "w", "workers/", or "workers/pi"
//     when the Worker is pi-agent. Every key this guest can see that matches
//     it is in its own folder, so the folder is the exact answer. Forwarding it
//     as asked would list the siblings: `workers/pi` matches `workers/pi-agent/`
//     AND `workers/pi/` — a partial segment is how a prefix fence leaks;
//   - anything else names a part of the bucket the guest has no view of, and is
//     refused.
func cellS3CleanPrefixArg(f cellS3Fleet, raw string) (string, error) {
	if err := f.validate(); err != nil {
		return "", err
	}
	if strings.ContainsRune(raw, 0) {
		return "", fmt.Errorf("prefix contains NUL")
	}
	dir, tail := path.Split(raw)
	d, err := cellS3NormalizeKey(dir)
	if err != nil {
		return "", err
	}
	if d != "" {
		d += "/"
	}
	p := d + tail
	switch {
	case strings.HasPrefix(p, f.guestRoot()):
		return f.orgRoot() + p, nil
	case strings.HasPrefix(f.guestRoot(), p):
		return cellS3Prefix(f), nil
	default:
		return "", fmt.Errorf("prefix is outside the cell's fleet %s", f)
	}
}

// ---------------------------------------------------------------------------
// Request authentication
// ---------------------------------------------------------------------------

// cellS3AuthError is returned for every rejection. The gateway answers all of
// them identically — same status, same body — because distinguishing "no such
// key" from "bad signature" from "wrong source address" tells an attacker which
// half of a guess was right.
var cellS3AuthError = fmt.Errorf("access denied")

// authenticateCellS3 resolves and verifies a request. The returned identity is
// the ONLY thing that decides which prefix the request may touch.
func authenticateCellS3(r *http.Request, region string, now time.Time) (*cellS3Identity, error) {
	accessKey, scopeDate, sigRegion, signed, signature, err := parseCellS3Authorization(r)
	if err != nil {
		return nil, cellS3AuthError
	}
	id := lookupCellS3Identity(accessKey)
	if id == nil {
		return nil, cellS3AuthError
	}
	if id.GuestIP != "" && cellS3SourceIP(r) != id.GuestIP {
		// Anti-spoof already binds a guest to its address at L2, so this turns a
		// leaked key into one that only works from the guest it leaked from.
		return nil, cellS3AuthError
	}
	if sigRegion != region {
		return nil, cellS3AuthError
	}
	amzDate := r.Header.Get("X-Amz-Date")
	if len(amzDate) < 8 || scopeDate != amzDate[:8] {
		return nil, cellS3AuthError
	}
	t, perr := time.Parse("20060102T150405Z", amzDate)
	if perr != nil || now.Sub(t) > 15*time.Minute || t.Sub(now) > 5*time.Minute {
		return nil, cellS3AuthError
	}
	canonicalHeaders, herr := canonicalGatewayHeaders(r, signed)
	if herr != nil {
		return nil, cellS3AuthError
	}
	payload := r.Header.Get("X-Amz-Content-Sha256")
	if payload == "" || (payload != "UNSIGNED-PAYLOAD" && !isHexSHA256(payload)) {
		return nil, cellS3AuthError
	}
	canonical := strings.Join([]string{
		r.Method,
		canonicalGatewayPath(r.URL),
		canonicalGatewayQuery(r.URL),
		canonicalHeaders,
		signed,
		payload,
	}, "\n")
	scope := strings.Join([]string{scopeDate, sigRegion, "s3", "aws4_request"}, "/")
	stringToSign := "AWS4-HMAC-SHA256\n" + amzDate + "\n" + scope + "\n" + sha256Hex([]byte(canonical))
	key := hmacSHA256([]byte("AWS4"+id.SecretKey), []byte(scopeDate))
	key = hmacSHA256(key, []byte(sigRegion))
	key = hmacSHA256(key, []byte("s3"))
	key = hmacSHA256(key, []byte("aws4_request"))
	expected := hex.EncodeToString(hmacSHA256(key, []byte(stringToSign)))
	if subtle.ConstantTimeCompare([]byte(expected), []byte(signature)) != 1 {
		return nil, cellS3AuthError
	}
	return id, nil
}

// parseCellS3Authorization pulls the five fields the signature needs out of the
// header, refusing anything ambiguous. Duplicate fields and duplicate signed
// headers are both refused rather than last-one-wins: an attacker who can get
// two spellings of one field past a parser can usually get the verifier and the
// forwarder to read different ones.
func parseCellS3Authorization(r *http.Request) (accessKey, scopeDate, region, signed, signature string, err error) {
	if len(r.Header.Values("Authorization")) != 1 ||
		len(r.Header.Values("X-Amz-Date")) != 1 ||
		len(r.Header.Values("X-Amz-Content-Sha256")) != 1 {
		return "", "", "", "", "", fmt.Errorf("ambiguous signed headers")
	}
	auth := r.Header.Get("Authorization")
	if !strings.HasPrefix(auth, "AWS4-HMAC-SHA256 ") {
		return "", "", "", "", "", fmt.Errorf("scheme")
	}
	fields := map[string]string{}
	for _, part := range strings.Split(strings.TrimPrefix(auth, "AWS4-HMAC-SHA256 "), ",") {
		k, v, ok := strings.Cut(strings.TrimSpace(part), "=")
		if !ok {
			return "", "", "", "", "", fmt.Errorf("field")
		}
		if _, dup := fields[k]; dup {
			return "", "", "", "", "", fmt.Errorf("duplicate field")
		}
		fields[k] = v
	}
	bits := strings.Split(fields["Credential"], "/")
	if len(bits) != 5 || bits[3] != "s3" || bits[4] != "aws4_request" {
		return "", "", "", "", "", fmt.Errorf("credential")
	}
	if fields["SignedHeaders"] == "" || fields["Signature"] == "" {
		return "", "", "", "", "", fmt.Errorf("incomplete")
	}
	return bits[0], bits[1], bits[2], fields["SignedHeaders"], fields["Signature"], nil
}

// cellS3SourceIP is the peer address with the port stripped. RemoteAddr is set
// by the kernel from the accepted connection, so unlike any header it cannot be
// chosen by the client.
func cellS3SourceIP(r *http.Request) string {
	addr := r.RemoteAddr
	if i := strings.LastIndex(addr, ":"); i > 0 {
		addr = addr[:i]
	}
	return strings.Trim(addr, "[]")
}
