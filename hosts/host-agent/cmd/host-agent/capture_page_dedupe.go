package main

import (
	"log"
	"regexp"
	"strings"
	"sync"
	"time"
)

// Page dedupe for the FROZEN capture refusal.
//
// THE REFUSAL ITSELF IS CORRECT AND STAYS. A frozen capture that trips the
// integrity gate is the one shape that means real damage (see
// isSelfHealingCaptureRefusal for the unfrozen half), so the backup must fail
// and the image must not reach S3. What follows is only about WHO HEARS IT, and
// how often.
//
// WHAT IT COSTS TODAY — prod node-1 (host_64C819JXWMPWYE3FKG4AESPMMQ),
// 2026-08-29/30. ONE sandbox, sbx_01M12R2XWZNZSJHTTF09Y279D1, produced 475
// failed backup commands across 1425 attempts in 9.4 hours and 1428 Better
// Stack pages — 100% of that host's alert volume for the window — every one of
// them byte-identical:
//
//	backup rootfs integrity gate (FROZEN capture — this is real): refusing to
//	upload /var/platinum/data/backups/<id>.rootfs.ext4: e2fsck corrected
//	structural damage: Inode 1247352 extent tree (at level 1) could be shorter.
//	Optimize? yes
//
// 1428 pages carry exactly as much information as the first one. What they add
// is the pressure to mute the channel, and a muted channel is how the next real
// corruption goes unseen — the same argument that took the slow-clone alert out
// of captureErr.
//
// THE UNDERLYING FALSE POSITIVE IS FIXED SEPARATELY AND FIRST: that line is
// e2fsck's pass-1E extent-tree optimization on a structurally sound tree, and
// `-E no_optimize_extents` plus the benignFsckFix alternative now keep it out of
// the structural set entirely (see fsckExt4). This exists for the NEXT one. A
// refusal that repeats identically cannot self-heal by definition — e2fsck runs
// on a throwaway reflink clone, so whatever it "corrected" is discarded with the
// clone and the live rootfs reproduces the same finding on every subsequent
// attempt, for ever — so the second through 1428th page are structurally
// incapable of telling an operator anything the first did not.
//
// WHAT IS DELIBERATELY NOT DEDUPED:
//
//   - a DIFFERENT sandbox — a second box going bad is news, and news that a
//     first box's storm must not hide;
//   - a DIFFERENT findings signature on the same sandbox — the damage shape
//     changed, which is a new fact and pages immediately;
//   - the refusal, the command failure, or the journal. Every suppressed
//     occurrence still log.Printf's, so the host journal keeps the full 1425 and
//     `grep` remains the ground truth.
//
// IN-MEMORY STATE IS DELIBERATE. It resets on agent restart, so a fleet roll
// re-pages each still-broken sandbox exactly once — which is the correct
// behaviour, not a leak: a roll is when someone is looking, and a box that is
// still refusing after a restart deserves to say so once. The durable
// "still broken" signal is not this: backup_stale on the control plane fires
// when a sandbox stops producing backups at all, and it fires whether or not
// this window is open.
const frozenCaptureRefusalPageWindow = 6 * time.Hour

// frozenRefusalPageState is one (sandbox, findings) window: when it last paged,
// and how many identical occurrences have been swallowed since.
type frozenRefusalPageState struct {
	pagedAt    time.Time
	suppressed int
}

var (
	frozenRefusalPagesMu sync.Mutex
	frozenRefusalPages   = map[string]*frozenRefusalPageState{}
)

// frozenRefusalSandboxRe pulls the sandbox id out of the staging path the
// refusal names (…/backups/<id>.rootfs.ext4). The page gate in handle() sees
// only op/errMsg — the command payload's SandboxID is scoped to the case block
// — so the id is read back out of the message it is already in.
var frozenRefusalSandboxRe = regexp.MustCompile(`sbx_[A-Za-z0-9]+`)

// fsckStructuralDamageMarker is where repairBackupRootfsWith joins the findings
// onto the refusal. Everything after it is the damage shape; everything before
// it is the path, which is per-sandbox and therefore already in the key.
const fsckStructuralDamageMarker = "e2fsck corrected structural damage: "

// frozenCaptureRefusalKey reduces a refusal to the pair that decides whether it
// is the same page: WHICH sandbox, and WHAT e2fsck found. Keying on the findings
// text (inode numbers included — the inode IS the damage shape) is what makes a
// changed failure page immediately instead of hiding inside an open window.
//
// A message with no recognisable sandbox id keeps its whole body as the key
// rather than collapsing onto the findings alone: a key that cannot identify the
// box must never be able to merge two boxes' pages.
func frozenCaptureRefusalKey(errMsg string) string {
	body := strings.TrimPrefix(errMsg, frozenCaptureRefusalPrefix)
	sandbox := frozenRefusalSandboxRe.FindString(body)
	if sandbox == "" {
		return "\x00" + body
	}
	findings := body
	if i := strings.Index(body, fsckStructuralDamageMarker); i >= 0 {
		findings = body[i+len(fsckStructuralDamageMarker):]
	}
	return sandbox + "\x00" + findings
}

// admitFrozenCaptureRefusalPageAt reports whether this failed command should
// reach the error tracker, and how many identical occurrences were suppressed
// since the last time it did.
//
// Anything that is not a frozen-capture refusal of a backup passes straight
// through untouched (page, 0) and never touches the state — this gate must
// narrow exactly one message class and nothing else.
func admitFrozenCaptureRefusalPageAt(op, errMsg string, now time.Time) (bool, int) {
	if op != "sandbox.backup" || !strings.HasPrefix(errMsg, frozenCaptureRefusalPrefix) {
		return true, 0
	}
	key := frozenCaptureRefusalKey(errMsg)

	frozenRefusalPagesMu.Lock()
	defer frozenRefusalPagesMu.Unlock()

	// Drop windows that have expired with nothing left to report. An entry whose
	// window elapsed pages again on its next occurrence anyway, so forgetting it
	// is semantically identical — but only once its suppressed count is zero,
	// because that count is owed to the re-page. Keeps the map bounded by the
	// number of currently-failing sandboxes rather than by uptime.
	for k, st := range frozenRefusalPages {
		if k != key && st.suppressed == 0 && now.Sub(st.pagedAt) > frozenCaptureRefusalPageWindow {
			delete(frozenRefusalPages, k)
		}
	}

	st, seen := frozenRefusalPages[key]
	if !seen {
		frozenRefusalPages[key] = &frozenRefusalPageState{pagedAt: now}
		return true, 0
	}
	if now.Sub(st.pagedAt) >= frozenCaptureRefusalPageWindow {
		suppressed := st.suppressed
		st.pagedAt = now
		st.suppressed = 0
		return true, suppressed
	}
	st.suppressed++
	return false, st.suppressed
}

// admitFrozenCaptureRefusalPage is the call site's form: it applies the window
// and guarantees the occurrence is recorded SOMEWHERE even when it is silenced.
// A suppressed page still writes a journal line naming the sandbox, the running
// count and when the window reopens, so an operator reading the host can always
// reconstruct the full storm the tracker was spared.
func admitFrozenCaptureRefusalPage(op, errMsg string) (bool, int) {
	page, suppressed := admitFrozenCaptureRefusalPageAt(op, errMsg, time.Now())
	switch {
	case page && suppressed > 0:
		log.Printf("[backup] frozen-capture integrity refusal is STILL failing after %s — re-paging, "+
			"%d identical occurrence(s) suppressed since the last page: %s", frozenCaptureRefusalPageWindow, suppressed, errMsg)
	case !page:
		log.Printf("[backup] frozen-capture integrity refusal repeated identically (#%d suppressed in this %s "+
			"window; the first one paged and this cannot self-heal — e2fsck runs on a throwaway clone): %s",
			suppressed, frozenCaptureRefusalPageWindow, errMsg)
	}
	return page, suppressed
}
