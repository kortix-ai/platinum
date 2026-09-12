package main

// One permanently-failing sandbox must not own the host's alert budget.
//
// PROD node-1 (host_64C819JXWMPWYE3FKG4AESPMMQ), 2026-08-29/30:
// sbx_01M12R2XWZNZSJHTTF09Y279D1 produced 475 failed backup commands across
// 1425 attempts in 9.4 hours and 1428 Better Stack pages — 100% of that host's
// alert volume for the window — every one of them byte-identical. The refusal
// is right and stays; page 1428 simply carried nothing page 1 did not.
//
// A frozen-capture refusal that repeats identically CANNOT self-heal, which is
// what makes deduping it safe: e2fsck runs on a throwaway reflink clone, so
// whatever it corrected is discarded with the clone and the live rootfs
// reproduces the same finding on the next attempt for ever. There is no dice to
// re-roll (contrast isSelfHealingCaptureRefusal, where there is).

import (
	"fmt"
	"strings"
	"testing"
	"time"
)

// The refusal the incident produced, verbatim, assembled the way handle() does.
func frozenRefusal(sandbox, findings string) string {
	return fmt.Sprintf("%srefusing to upload /var/platinum/data/backups/%s.rootfs.ext4: %s%s",
		frozenCaptureRefusalPrefix, sandbox, fsckStructuralDamageMarker, findings)
}

const incidentFindings = "Inode 1247352 extent tree (at level 1) could be shorter.  Optimize? yes"

// THE WIRE BYTES ARE UNCHANGED. The prefix was extracted into a constant so the
// dedupe can recognise the class; extraction is only safe if the string is
// identical to the literal the handler used to format, which the control plane's
// stored errorMessage values and every existing classifier test depend on.
func TestFrozenPrefixIsByteIdenticalToTheShippedString(t *testing.T) {
	const shipped = "backup rootfs integrity gate (FROZEN capture — this is real): "
	if frozenCaptureRefusalPrefix != shipped {
		t.Fatalf("the FROZEN refusal prefix changed on the wire: %q != %q", frozenCaptureRefusalPrefix, shipped)
	}
	// And the UNFROZEN prefix — the one with three readers (the host page gate,
	// api/hosts.ts severity, scripts/alert-cron.ts) — is untouched by any of this.
	if !isSelfHealingCaptureRefusal("sandbox.backup", unfrozenCaptureRefusalPrefix+"x") {
		t.Fatal("the unfrozen-capture classification regressed")
	}
	if isSelfHealingCaptureRefusal("sandbox.backup", frozenCaptureRefusalPrefix+"x") {
		t.Fatal("a FROZEN refusal was classified self-healing — real damage would stop being reported at all")
	}
}

func TestFirstFrozenRefusalPagesAndIdenticalRepeatsAreSuppressed(t *testing.T) {
	msg := frozenRefusal("sbx_DEDUPEFIRST", incidentFindings)
	t0 := time.Now()

	page, suppressed := admitFrozenCaptureRefusalPageAt("sandbox.backup", msg, t0)
	if !page || suppressed != 0 {
		t.Fatalf("the FIRST frozen-capture refusal did not page (page=%v suppressed=%d) — real damage must "+
			"always be reported once", page, suppressed)
	}
	// The 1425 attempts that followed in prod.
	for i := 1; i <= 25; i++ {
		page, suppressed = admitFrozenCaptureRefusalPageAt("sandbox.backup", msg, t0.Add(time.Duration(i)*time.Minute))
		if page {
			t.Fatalf("repeat #%d paged again — this is the 1428-page storm", i)
		}
		if suppressed != i {
			t.Fatalf("repeat #%d reported %d suppressed; the count must be exact or the re-page understates "+
				"how long the box has been broken", i, suppressed)
		}
	}
}

func TestWindowReopensAndCarriesTheSuppressedCount(t *testing.T) {
	msg := frozenRefusal("sbx_DEDUPEWINDOW", incidentFindings)
	t0 := time.Now()
	if page, _ := admitFrozenCaptureRefusalPageAt("sandbox.backup", msg, t0); !page {
		t.Fatal("first refusal did not page")
	}
	for i := 1; i <= 7; i++ {
		admitFrozenCaptureRefusalPageAt("sandbox.backup", msg, t0.Add(time.Duration(i)*time.Minute))
	}
	// Still inside the window a minute before it closes.
	if page, _ := admitFrozenCaptureRefusalPageAt("sandbox.backup", msg, t0.Add(frozenCaptureRefusalPageWindow-time.Minute)); page {
		t.Fatal("the window reopened early — 6h is the whole bound on the storm")
	}
	page, suppressed := admitFrozenCaptureRefusalPageAt("sandbox.backup", msg, t0.Add(frozenCaptureRefusalPageWindow))
	if !page {
		t.Fatal("a still-broken sandbox went silent for ever — the window must reopen so 'still failing' is " +
			"visible without reading the journal")
	}
	if suppressed != 8 {
		t.Fatalf("the re-page carried %d suppressed, want 8 — a gap that does not say what happened in it "+
			"reads as 'it stopped' instead of 'it never did'", suppressed)
	}
	// And the reopened window starts empty.
	if page, sup := admitFrozenCaptureRefusalPageAt("sandbox.backup", msg, t0.Add(frozenCaptureRefusalPageWindow+time.Minute)); page || sup != 1 {
		t.Fatalf("the reopened window did not reset (page=%v suppressed=%d)", page, sup)
	}
}

func TestADifferentSandboxPagesImmediately(t *testing.T) {
	t0 := time.Now()
	first := frozenRefusal("sbx_DEDUPEBOXONE", incidentFindings)
	second := frozenRefusal("sbx_DEDUPEBOXTWO", incidentFindings)
	admitFrozenCaptureRefusalPageAt("sandbox.backup", first, t0)
	admitFrozenCaptureRefusalPageAt("sandbox.backup", first, t0.Add(time.Minute))
	if page, _ := admitFrozenCaptureRefusalPageAt("sandbox.backup", second, t0.Add(2*time.Minute)); !page {
		t.Fatal("a SECOND box going bad was hidden behind the first box's open window — one sandbox's storm " +
			"must never mask another sandbox's first failure")
	}
}

func TestADifferentFindingsSignaturePagesImmediately(t *testing.T) {
	const box = "sbx_DEDUPESHAPE"
	t0 := time.Now()
	admitFrozenCaptureRefusalPageAt("sandbox.backup", frozenRefusal(box, incidentFindings), t0)
	admitFrozenCaptureRefusalPageAt("sandbox.backup", frozenRefusal(box, incidentFindings), t0.Add(time.Minute))

	worse := "Entry 'f5' in /dir1 (12) has deleted/unused inode 393742.  Clear? yes"
	if page, _ := admitFrozenCaptureRefusalPageAt("sandbox.backup", frozenRefusal(box, worse), t0.Add(2*time.Minute)); !page {
		t.Fatal("the damage shape CHANGED on an already-storming box and did not page — a new finding is a " +
			"new fact, and the 2026-08-15 scribbled-inode signature is exactly the one that must get through")
	}
	// Even a different inode number is a different shape and pages.
	other := "Inode 999999 extent tree (at level 1) could be shorter.  Optimize? yes"
	if page, _ := admitFrozenCaptureRefusalPageAt("sandbox.backup", frozenRefusal(box, other), t0.Add(3*time.Minute)); !page {
		t.Fatal("a different inode was folded into the open window — the inode IS part of the damage shape")
	}
}

func TestNothingButTheFrozenRefusalIsEverDeduped(t *testing.T) {
	t0 := time.Now()
	for _, tc := range []struct {
		name, op, msg string
	}{
		{"an unfrozen refusal (already silenced by its own class)", "sandbox.backup", unfrozenCaptureRefusalPrefix + "refusing to upload x: y"},
		{"an unrelated backup failure", "sandbox.backup", "backup s3 upload: context deadline exceeded"},
		{"the reflink diagnosis", "sandbox.backup", "backup reflink copy: reflink unavailable for /x"},
		{"another op carrying the same words", "sandbox.archive", frozenRefusal("sbx_DEDUPEOTHEROP", incidentFindings)},
	} {
		for i := 0; i < 3; i++ {
			page, suppressed := admitFrozenCaptureRefusalPageAt(tc.op, tc.msg, t0.Add(time.Duration(i)*time.Minute))
			if !page || suppressed != 0 {
				t.Fatalf("%s was rate-limited by the frozen-refusal window (page=%v suppressed=%d) — this gate "+
					"must narrow exactly one message class", tc.name, page, suppressed)
			}
		}
	}
}

func TestRefusalKeySeparatesSandboxFromFindings(t *testing.T) {
	a := frozenCaptureRefusalKey(frozenRefusal("sbx_KEYONE", incidentFindings))
	b := frozenCaptureRefusalKey(frozenRefusal("sbx_KEYTWO", incidentFindings))
	if a == b {
		t.Fatal("two sandboxes produced the same page key")
	}
	if !strings.Contains(a, "sbx_KEYONE") || !strings.Contains(a, incidentFindings) {
		t.Fatalf("the key dropped the sandbox or the findings: %q", a)
	}
	// A message with no sandbox id must not collapse onto the findings alone.
	x := frozenCaptureRefusalKey(frozenCaptureRefusalPrefix + "refusing to upload /a: " + fsckStructuralDamageMarker + incidentFindings)
	y := frozenCaptureRefusalKey(frozenCaptureRefusalPrefix + "refusing to upload /b: " + fsckStructuralDamageMarker + incidentFindings)
	if x == y {
		t.Fatal("two unidentifiable refusals shared a key — a key that cannot name the box must never merge boxes")
	}
}
