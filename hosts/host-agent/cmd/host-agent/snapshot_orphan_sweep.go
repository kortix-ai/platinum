package main

import (
	"log"
	"os"
	"path/filepath"
	"regexp"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/cas"
)

// snapshotOrphanSweep reclaims leaked per-sandbox snapshot dirs under
// dataRoot/snapshots/<sbx_id>/. These hold explicit user/template snapshots
// (rootfs.ext4 reflink copies) AND, for large stateful boxes, multi-GB blobs.
// The delete-time path (sandbox.delete → RemoveAll(snapshots/<id>)) is the
// primary defence; this sweep is the safety net for anything that path ever
// missed — a lost sandbox.delete command, a pre-fix leaked dir, or a host that
// was offline when the CP tried to enqueue the delete. On prod host .121 seven
// such dirs (~41 GB each, ~226 GB total) had accumulated for sandboxes whose DB
// state was already `deleted`.
//
// SAFETY — this can never delete a live sandbox's snapshot:
//   1. Authority lives on the CP, not here. We ask the CP "which of these ids
//      are safe to reap?" via the SAME heartbeat contract the jaildir reaper
//      already trusts in prod: we send the candidate ids under `diskJailDirs`
//      and delete ONLY the ids the CP echoes back under `reapDisk`. The CP's
//      keep-query answers a DIFFERENT question for this namespace, so it gets
//      its own field: reapSnapshots.
//
//      THIS COMMENT USED TO SAY the jaildir keep-set applied unchanged — "no CP
//      change needed". IT WAS WRONG, AND IT DESTROYED CUSTOMER DATA. reapDisk
//      deliberately does NOT keep an archived sandbox:
//
//        hosts.ts: AND NOT (state = 'archived' AND archive_s3_key IS NOT NULL)
//
//      justified there by "a later /start re-fetches from S3". True of vms/<id>,
//      which archive uploads. VACUOUS for snapshots/<id>, which archive NEVER
//      uploads (main.go tars and removes only vms/<id>) and which lives nowhere
//      else — an explicit snapshot's manifest key is a local:// path.
//
//      So archiving a sandbox — the DEFAULT, automatic after 7 idle days, and
//      escalated under disk pressure — made every explicit snapshot of it
//      eligible for deletion. Verified on prod 2026-08-11: all three archived
//      sandboxes with snapshot rows on .121 had their snapshot dirs GONE while
//      the rows survived, so the API still listed them as restorable and the
//      loss only surfaces when a restore/clone/fork finally fails.
//   2. Fail-CLOSED on every ambiguity. A network error, a non-200, or a missing
//      reapDisk field yields an empty reap-set → we delete NOTHING this cycle.
//      A transient CP outage or an old CP therefore leaves every dir untouched.
//   3. Grace window. Dirs whose newest mtime is within snapshotOrphanGrace are
//      skipped so we never race an in-progress stop/snapshot that is mid-write
//      into snapshots/<id>/<snapshotId>/ before its sandbox row is queryable.
//
// Wired from the hourly maintenance goroutine in main.go. 1 h cadence is ample:
// leaked dirs are a slow accumulation, and the delete-time path already handles
// the common case immediately.

// snapshotOrphanGrace: never reap a snapshot dir touched more recently than
// this — long enough to clear a slow (8 GiB) stateful snapshot write that
// straddles the sweep tick, short enough that a genuinely-orphaned dir is
// reclaimed on the next hourly run. Hardcoded (project rule: no env knobs).
const snapshotOrphanGrace = time.Hour

// Mirror the CP-side reapDisk id filter (hosts.ts): only sbx_[A-Z0-9]+ dirs are
// ever sent to / accepted from the CP. Anything else on disk is ignored.
var sbxDirRe = regexp.MustCompile(`^sbx_[A-Z0-9]+$`)

func snapshotOrphanSweep() {
	base := filepath.Join(dataRoot, "snapshots")
	entries, err := os.ReadDir(base)
	if err != nil {
		return // no snapshots dir yet, or unreadable — nothing to sweep
	}
	cutoff := time.Now().Add(-snapshotOrphanGrace)
	candidates := make([]string, 0, len(entries))
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		name := e.Name()
		if !sbxDirRe.MatchString(name) {
			continue
		}
		// Grace guard: skip anything written within the window so we can't race
		// an in-progress stop/snapshot mid-write (the sandbox row may not be
		// queryable yet). Newest mtime across the dir + its immediate snapshot
		// children — a reflink lands rootfs.ext4 inside snapshots/<id>/<snapId>/.
		if snapshotDirNewestMtime(filepath.Join(base, name)).After(cutoff) {
			continue
		}
		candidates = append(candidates, name)
		if len(candidates) >= 5000 { // same cap the jaildir reaper uses
			break
		}
	}
	if len(candidates) == 0 {
		return
	}

	// Ask the CP which of these are authoritatively gone. Reuse the heartbeat
	// endpoint's diskJailDirs→reapDisk contract; no new CP route.
	//
	// CRITICAL: send ONLY diskJailDirs — never ownedSandboxes. The CP's phantom
	// reaper fires whenever ownedSandboxes is PRESENT (even empty []) and marks
	// every running VM on this host NOT in that set failed-start; the stale
	// reaper is similar. Omitting the field leaves body.ownedSandboxes undefined
	// so BOTH reapers are skipped, while reapDisk (which reads only diskJailDirs)
	// still runs. This makes the probe genuinely read-only w.r.t. live VMs. The
	// real 5 s heartbeat loop keeps last_heartbeat fresh; this extra call also
	// re-stamps it. Re-stamping is harmless — but the beat is NOT otherwise
	// side-effect free, which is what this comment used to claim: the handler
	// also REPLACES the capability columns from the body. See the body below.
	var resp struct {
		// reapSnapshots, NOT reapDisk. See the note above about why the jaildir
		// verdict is wrong for this namespace. Absent (older CP) => reap nothing.
		ReapSnapshots []string `json:"reapSnapshots"`
		ReapDisk      []string `json:"reapDisk"`
	}
	body := map[string]any{
		"diskJailDirs": candidates,
		// CAPABILITY FIELDS ARE MANDATORY ON EVERY BEAT, including this probe.
		//
		// The CP's heartbeat handler writes hosts.cas_trash_v and
		// hosts.secret_policy_v from the body with ABSENT ⇒ 0, unconditionally,
		// so that a rolled-back agent RETRACTS a capability it no longer has.
		// That design only holds if "the field is missing" means "this agent
		// predates it" — which is exactly what the 5 s beat's comment promises.
		// This probe reuses the same endpoint, so a body without them is
		// indistinguishable from a downgrade and retracts both.
		//
		// PROD 2026-08-15, measured: the nightly cas-gc-s3 sweep found 547,644
		// orphans (534.81 GiB) and STOPPED at 175,500 — 32% — reporting
		// "1 of 3 hosts cannot read the quarantine namespace ... roll the
		// host-agent". All three hosts ran the SAME binary (sha 297dcf75de79),
		// none had restarted in 17 h, and all three read cas_trash_v=1 minutes
		// later. The gate re-reads the DB per batch and sampled the trough this
		// probe had just written. ~363 GiB went unreclaimed, and the operator
		// advice it printed — roll the agent — would have changed nothing.
		//
		// secret_policy_v (2 in prod) rides the same handler and is worse than
		// a stalled sweep: at 0 the host stops attracting credential-bearing
		// sandboxes, so this probe silently flaps placement eligibility.
		//
		// The comment below claiming this call is "harmless" was wrong about
		// exactly this. Sent unconditionally, same as the real beat.
		"casTrashV": cas.TrashWireVersion,
		"secretsV":  secretsCapability(),
		// Same contract, third field. The CP DELETES metadata.runnerKinds when
		// the beat omits it — "a current agent sends this on every beat
		// unconditionally, so absence means exactly one thing" — and this probe
		// is a beat as far as that handler is concerned. Omitting it stripped
		// the list on every sweep cycle, so hostRunnerKindGate fell back to
		// microVM-only and a cell-capable host stopped being offered isolate
		// work until the next 5 s beat put the list back.
		"runnerKinds": advertisedRunnerKinds(),
	}
	sharedCapabilityReason := addSharedVolumeCapability(body)
	// Same replace-on-beat contract as everything above: the CP writes
	// juicefs_volume_v with absent⇒0, so omitting this here retracted the
	// host's JuiceFS capability on every sweep cycle. Observed on a live host
	// — a healthy, mounted, fully-fingerprinted host sat at juicefsVolumeV=0
	// and was silently unschedulable for JuiceFS work, with no log line
	// anywhere explaining why.
	addJuiceFSVolumeCapability(body)
	if err := postJSON("/internal/hosts/"+hostID+"/heartbeat", body, &resp); err != nil {
		// Fail-closed: on ANY CP error we delete nothing this cycle.
		log.Printf("[snapshot-orphan-sweep] CP probe failed (%d candidates, reaping none): %v", len(candidates), err)
		return
	}
	noteAcceptedSharedVolumeCapability(body, sharedCapabilityReason)
	// FAIL CLOSED against a CP that does not send reapSnapshots yet. Leaving an
	// orphan snapshot dir costs disk; deleting a live one costs the customer
	// their only copy. During a rollout the CP leads the hosts, but never assume
	// the ordering held.
	if resp.ReapSnapshots == nil {
		log.Printf("[snapshot-orphan-sweep] CP sent no reapSnapshots (%d candidates, reaping none)", len(candidates))
		return
	}
	if len(resp.ReapSnapshots) == 0 {
		return // CP kept everything (or returned no verdict) → nothing to do
	}
	// Only the ids the CP AUTHORITATIVELY marked reapable. Intersect with our
	// candidate set defensively so a malformed response can't make us delete an
	// arbitrary path, and re-validate the id shape before touching disk.
	cand := make(map[string]struct{}, len(candidates))
	for _, c := range candidates {
		cand[c] = struct{}{}
	}
	reaped := 0
	var freedNote string
	for _, id := range resp.ReapSnapshots {
		if !sbxDirRe.MatchString(id) {
			continue
		}
		if _, ok := cand[id]; !ok {
			continue // CP echoed an id we didn't ask about — ignore
		}
		dir := filepath.Join(base, id)
		if err := os.RemoveAll(dir); err != nil {
			log.Printf("[snapshot-orphan-sweep] %s: remove failed: %v", id, err)
			continue
		}
		reaped++
		freedNote = id
	}
	if reaped > 0 {
		log.Printf("[snapshot-orphan-sweep] reclaimed %d orphaned snapshot dir(s) (CP-confirmed deleted; e.g. %s)", reaped, freedNote)
	}
}

// snapshotDirNewestMtime returns the newest mtime among a snapshots/<id> dir
// and its immediate children (the per-snapshot <snapshotId> subdirs). Zero time
// on a stat failure so the caller treats it as "just written" and keeps the dir
// (fail-safe: an unreadable dir is never a reap candidate).
func snapshotDirNewestMtime(dir string) time.Time {
	fi, err := os.Stat(dir)
	if err != nil {
		return time.Now() // can't tell → treat as fresh → keep
	}
	newest := fi.ModTime()
	children, err := os.ReadDir(dir)
	if err != nil {
		return time.Now()
	}
	for _, ch := range children {
		info, err := ch.Info()
		if err != nil {
			return time.Now()
		}
		if info.ModTime().After(newest) {
			newest = info.ModTime()
		}
	}
	return newest
}
