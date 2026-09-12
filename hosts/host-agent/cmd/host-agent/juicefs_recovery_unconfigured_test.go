package main

// A feature nobody enabled must not take down everyone's resume path.
//
// FOUND ON THE LIVE DEV FLEET, 2026-09-02 16:26-16:31, while end-to-end testing
// an unrelated fix. A freshly created sandbox with ZERO volumes of any kind:
//
//	create  → running
//	stop    → stopped
//	start   → failed-start
//	          "JuiceFS volume recovery: JuiceFS attachment recovery carrier is
//	           unavailable"
//
// Plain stop→start. No archive, no volume, no attachment. Every start on the
// fleet was failing, and each one published a failed_start + cmd_failed at
// error severity — so the control plane raised a production Error for it too.
//
// THE ORDERING WAS THE BUG. recoverJuiceFSVolumesForSandbox runs after EVERY
// sandbox.start (main.go), and it asked juicefsConfigFromEnv for the carrier
// BEFORE asking whether there was any attachment state to replay.
// juicefsConfigFromEnv refuses whenever PT_JUICEFS_ENVIRONMENT != "development",
// which is every host that has not opted in — so the answer was always "carrier
// unavailable", for work that did not exist. The caller then stopVMKeepDisk()s
// and publishes failed-start, leaving the box down.
//
// An unavailable carrier is a REAL failure when there is persisted state that
// needs it, and that half is unchanged and still tested below. What changed is
// only the order: no work, no carrier required.

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// withAttachmentRoot points juicefsAttachmentRoot at a temp dir for one test.
func withAttachmentRoot(t *testing.T, dir string) {
	t.Helper()
	prev := juicefsAttachmentRoot
	juicefsAttachmentRoot = dir
	t.Cleanup(func() { juicefsAttachmentRoot = prev })
}

// juicefsUnconfigured makes juicefsConfigFromEnv refuse, which is the state of
// every host that has not opted into JuiceFS.
func juicefsUnconfigured(t *testing.T) {
	t.Helper()
	prev, had := os.LookupEnv("PT_JUICEFS_ENVIRONMENT")
	_ = os.Unsetenv("PT_JUICEFS_ENVIRONMENT")
	t.Cleanup(func() {
		if had {
			_ = os.Setenv("PT_JUICEFS_ENVIRONMENT", prev)
		} else {
			_ = os.Unsetenv("PT_JUICEFS_ENVIRONMENT")
		}
	})
	if _, err := juicefsConfigFromEnv(); err == nil {
		t.Fatal("precondition failed: juicefsConfigFromEnv should refuse when the feature is not enabled")
	}
}

func TestStartOnAHostWithoutJuiceFSDoesNotFail(t *testing.T) {
	// The exact production shape: JuiceFS not enabled, attachment root never
	// created, sandbox has no volumes. This must be a no-op, not a failed start.
	juicefsUnconfigured(t)
	withAttachmentRoot(t, filepath.Join(t.TempDir(), "never-created"))

	if err := recoverJuiceFSVolumesForSandbox("sbx_no_volumes_at_all"); err != nil {
		t.Fatalf("a sandbox with no JuiceFS attachments failed its start on a host "+
			"without JuiceFS: %v — this is the 2026-09-02 dev-fleet outage", err)
	}
}

func TestAnEmptyAttachmentRootIsAlsoNoWork(t *testing.T) {
	// The directory can exist and be empty — the agent creates it on startup —
	// so "absent root" is not the only no-work shape, and the pre-existing
	// os.IsNotExist arm alone would not have covered a rolled host.
	juicefsUnconfigured(t)
	dir := t.TempDir()
	withAttachmentRoot(t, dir)

	if err := recoverJuiceFSVolumesForSandbox("sbx_empty_root"); err != nil {
		t.Fatalf("an EMPTY attachment root still failed the start: %v", err)
	}
}

func TestUnrelatedFilesInTheRootAreNotWork(t *testing.T) {
	// Only *.json attachment state counts. A stray log or lock file must not
	// resurrect the carrier requirement — that would reintroduce the outage on
	// any host that happens to have one.
	juicefsUnconfigured(t)
	dir := t.TempDir()
	withAttachmentRoot(t, dir)
	if err := os.WriteFile(filepath.Join(dir, "notes.txt"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(dir, "subdir.json"), 0o755); err != nil {
		t.Fatal(err)
	}

	if err := recoverJuiceFSVolumesForSandbox("sbx_stray_files"); err != nil {
		t.Fatalf("a non-attachment file made the start fail: %v", err)
	}
}

func TestPersistedAttachmentStateSTILLRequiresTheCarrier(t *testing.T) {
	// The other half, unchanged and load-bearing. With real attachment state on
	// disk there IS work to replay, and replaying it without the carrier would
	// mean reporting a VM healthy while its storage is unknown — the thing the
	// caller's stopVMKeepDisk exists to prevent. Narrowing the check must not
	// blunt it.
	juicefsUnconfigured(t)
	dir := t.TempDir()
	withAttachmentRoot(t, dir)
	if err := os.WriteFile(filepath.Join(dir, "vatt_real.json"), []byte(`{"meta":{"attachmentId":"vatt_real","volumeId":"vol_real","organizationId":"org_real","sandboxId":"sbx_with_state"}}`), 0o600); err != nil {
		t.Fatal(err)
	}

	err := recoverJuiceFSVolumesForSandbox("sbx_with_state")
	if err == nil {
		t.Fatal("persisted attachment state was replayed with NO carrier — a VM would be " +
			"reported healthy while its storage is unknown")
	}
	if !strings.Contains(err.Error(), "carrier is unavailable") {
		t.Fatalf("unexpected failure for persisted state: %v", err)
	}
}

func TestUnrelatedAttachmentStateDoesNotRequireCarrier(t *testing.T) {
	juicefsUnconfigured(t)
	dir := t.TempDir()
	withAttachmentRoot(t, dir)
	if err := os.WriteFile(filepath.Join(dir, "vatt_other.json"), []byte(`{"meta":{"attachmentId":"vatt_other","volumeId":"vol_other","organizationId":"org_other","sandboxId":"sbx_other"}}`), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := recoverJuiceFSVolumesForSandbox("sbx_without_attachments"); err != nil {
		t.Fatalf("another sandbox's valid attachment state required the disabled carrier: %v", err)
	}
}

func TestUnrelatedMalformedAttachmentStateDoesNotBreakVolumeFreeStart(t *testing.T) {
	juicefsUnconfigured(t)
	dir := t.TempDir()
	withAttachmentRoot(t, dir)
	// This record still identifies its owner, but is invalid attachment state
	// because it lacks the attachment identity and transport evidence.
	if err := os.WriteFile(filepath.Join(dir, "vatt_broken.json"), []byte(`{"meta":{"sandboxId":"sbx_other"}}`), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := recoverJuiceFSVolumesForSandbox("sbx_without_attachments"); err != nil {
		t.Fatalf("another sandbox's malformed attachment state broke a volume-free start: %v", err)
	}
}

func TestUnattributableAttachmentDamageFencesJuiceFSButNotOrdinaryStart(t *testing.T) {
	juicefsUnconfigured(t)
	dir := t.TempDir()
	withAttachmentRoot(t, dir)
	if err := os.WriteFile(filepath.Join(dir, "vatt_broken.json"), []byte(`not-json`), 0o600); err != nil {
		t.Fatal(err)
	}
	juicefsRootMountState.Lock()
	wasFenced := juicefsRootMountState.fenced
	juicefsRootMountState.fenced = false
	juicefsRootMountState.Unlock()
	t.Cleanup(func() {
		juicefsRootMountState.Lock()
		juicefsRootMountState.fenced = wasFenced
		juicefsRootMountState.Unlock()
	})

	if err := recoverJuiceFSVolumesForSandbox("sbx_without_attachments"); err != nil {
		t.Fatalf("unattributable state damage broke an ordinary start: %v", err)
	}
	if !juicefsRootMountFenced() {
		t.Fatal("unattributable attachment damage did not retract JuiceFS capability")
	}
}

func TestMatchingMalformedAttachmentStateFailsClosed(t *testing.T) {
	juicefsUnconfigured(t)
	dir := t.TempDir()
	withAttachmentRoot(t, dir)
	if err := os.WriteFile(filepath.Join(dir, "vatt_broken.json"), []byte(`{"meta":{"sandboxId":"sbx_with_state"}}`), 0o600); err != nil {
		t.Fatal(err)
	}

	err := recoverJuiceFSVolumesForSandbox("sbx_with_state")
	if err == nil || !strings.Contains(err.Error(), "state is unreadable") {
		t.Fatalf("matching malformed attachment state did not fail closed: %v", err)
	}
}

func TestTheCheapCheckRunsFirst(t *testing.T) {
	// Source guard on the ORDER, which is the entire fix. The behavioural tests
	// above would all pass again if someone moved the config gate back to the
	// top and the attachment root happened not to exist in their environment.
	raw, err := os.ReadFile("juicefs_volumes.go")
	if err != nil {
		t.Fatal(err)
	}
	body := string(raw)
	fn := body[strings.Index(body, "func recoverJuiceFSVolumesForSandbox("):]
	fn = fn[:strings.Index(fn, "\nfunc ")]
	readAt := strings.Index(fn, "juicefsAttachmentStatesForSandbox(sandboxID)")
	cfgAt := strings.Index(fn, "juicefsConfigFromEnv()")
	if readAt < 0 || cfgAt < 0 {
		t.Fatal("recoverJuiceFSVolumesForSandbox no longer has both the attachment scan and the config gate")
	}
	if cfgAt < readAt {
		t.Fatal("the JuiceFS carrier is required again BEFORE checking whether there is any " +
			"attachment to recover — this is exactly the ordering that failed every start on " +
			"the dev fleet on 2026-09-02")
	}
}
