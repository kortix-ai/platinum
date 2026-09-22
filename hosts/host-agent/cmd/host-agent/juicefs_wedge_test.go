package main

import (
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// A sandbox with a JuiceFS attachment, stopped and started, alternated WEDGED /
// healthy. A gated 8-cycle harness cross-referenced against the host journal
// settled what that alternation actually was:
//
//	cycle 1 WEDGED  <- resumed from stop-snap    cycle 2 HEALTHY <- cold boot
//	cycle 3 WEDGED  <- resumed from stop-snap    cycle 4 HEALTHY <- cold boot
//	cycle 5 WEDGED  <- resumed from stop-snap    cycle 6 HEALTHY <- cold boot
//	cycle 7 WEDGED  <- resumed from stop-snap    cycle 8 HEALTHY <- cold boot
//
// Every memory restore wedged. The healthy cycles were cold boots forced by the
// previous wedged stop, so the tenant's memory state was being discarded every
// other cycle and nothing said so. There was no good outcome.
//
// These tests pin the three properties that make that impossible: the stop
// proves the device out of the guest before it writes an image, the allocator
// never routes a replacement around a ghost, and a guest that is handed a ghost
// anyway is either made to re-probe it or refused.

// ── the allocator is a fence, not a router ──────────────────────────────────

func juicefsFakeCHInfo(t *testing.T, deviceTree []string, fsTags []string) func() {
	t.Helper()
	payload := map[string]any{}
	tree := map[string]any{}
	for _, id := range deviceTree {
		tree[id] = map[string]any{}
	}
	payload["device_tree"] = tree
	fs := make([]map[string]any, 0, len(fsTags))
	for _, tag := range fsTags {
		fs = append(fs, map[string]any{"tag": tag})
	}
	payload["config"] = map[string]any{"fs": fs}
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	previous := juicefsCHInfo
	juicefsCHInfo = func(string) ([]byte, error) { return raw, nil }
	return func() { juicefsCHInfo = previous }
}

func TestAddFSDeviceIDReturnsTheBaseTagWhenTheFamilyIsClear(t *testing.T) {
	defer juicefsFakeCHInfo(t, []string{"_disk0", "_net1", "__rng"}, nil)()
	id, err := juicefsCHAddFSDeviceID("/api.sock", "vatt_clear")
	if err != nil {
		t.Fatalf("a clear device tree must yield the attachment's own tag: %v", err)
	}
	if want := sharedVolumeTag("vatt_clear"); id != want {
		t.Fatalf("device id = %q, want the tag %q", id, want)
	}
}

// The ghost's identifier is held and CANNOT be removed. Publishing a
// replacement under any other name puts it on the ghost's PCI slot, which the
// guest does not re-probe, so the guest keeps resolving the tag to the corpse
// and the mount hangs while the agent reports success. Refuse instead.
func TestAddFSDeviceIDRefusesAnyHeldFamilyMember(t *testing.T) {
	tag := sharedVolumeTag("vatt_ghost")
	for _, held := range []string{tag, tag + "-r1", tag + "-r7"} {
		restore := juicefsFakeCHInfo(t, []string{"_disk0", held}, nil)
		id, err := juicefsCHAddFSDeviceID("/api.sock", "vatt_ghost")
		restore()
		if !errors.Is(err, errJuiceFSTransportPoisoned) {
			t.Fatalf("held identifier %q produced id=%q err=%v; want errJuiceFSTransportPoisoned", held, id, err)
		}
		if id != "" {
			t.Fatalf("held identifier %q still minted a replacement id %q", held, id)
		}
	}
}

// The "-rN" allocator is the mechanism that handed a guest a corpse while
// reporting success. It must not come back by any name outside the one repair
// path that afterwards PROVES the guest re-probed the device.
func TestNothingRoutesAroundAGhostExceptTheProvenRepair(t *testing.T) {
	src := readSource(t, "juicefs_volumes.go")
	if strings.Contains(src, "func juicefsCHFreeDeviceID") {
		t.Fatal("juicefsCHFreeDeviceID is back: an identifier allocator that silently skips a held id is the defect")
	}
	minters := []string{}
	for _, name := range []string{"juicefsCHGhostRepairDeviceID("} {
		for _, file := range []string{"juicefs_volumes.go", "juicefs_ghost_repair.go", "main.go", "pause.go"} {
			body := readSource(t, file)
			for _, at := range indexesOf(body, name) {
				line := body[strings.LastIndex(body[:at], "\n")+1:]
				line = line[:strings.Index(line, "\n")]
				if strings.HasPrefix(strings.TrimSpace(line), "func ") {
					continue
				}
				minters = append(minters, file+": "+strings.TrimSpace(line))
			}
		}
	}
	if len(minters) != 1 || !strings.HasPrefix(minters[0], "juicefs_ghost_repair.go:") {
		t.Fatalf("the repair identifier is minted somewhere other than the one repair path: %v", minters)
	}
	repair := funcBody(t, readSource(t, "juicefs_ghost_repair.go"), "func juicefsPublishDeviceIdentity(")
	if !strings.Contains(repair, "juicefsGhostRepairEnabled()") {
		t.Fatal("the repair path is not gated by juicefsGhostRepairEnabled")
	}
}

// ── the stop proves the device gone before it writes a memory image ─────────

type fakeCHDevices struct {
	tree    []string
	removed []string
	replies map[string]string // id -> refusal text; absent means the removal succeeds
	linger  bool              // the tree keeps advertising the family after an accepted removal
}

func juicefsFakeCHDeviceTree(t *testing.T, f *fakeCHDevices) func() {
	t.Helper()
	prevInfo, prevRemove := juicefsCHInfo, juicefsCHRemoveDevice
	prevInterval, prevDeadline := juicefsCHDeviceAbsencePollInterval, juicefsCHDeviceAbsencePollDeadline
	juicefsCHDeviceAbsencePollInterval, juicefsCHDeviceAbsencePollDeadline = time.Millisecond, 20*time.Millisecond
	juicefsCHInfo = func(string) ([]byte, error) {
		tree := map[string]any{}
		for _, id := range f.tree {
			tree[id] = map[string]any{}
		}
		return json.Marshal(map[string]any{"device_tree": tree, "config": map[string]any{"fs": []any{}}})
	}
	juicefsCHRemoveDevice = func(_, id string) ([]byte, error) {
		if reply, refused := f.replies[id]; refused {
			return []byte(reply), errors.New(reply)
		}
		f.removed = append(f.removed, id)
		if !f.linger {
			kept := f.tree[:0]
			for _, existing := range f.tree {
				if existing != id {
					kept = append(kept, existing)
				}
			}
			f.tree = kept
		}
		return []byte("ok"), nil
	}
	return func() {
		juicefsCHInfo, juicefsCHRemoveDevice = prevInfo, prevRemove
		juicefsCHDeviceAbsencePollInterval, juicefsCHDeviceAbsencePollDeadline = prevInterval, prevDeadline
	}
}

func TestPauseUnplugProvesTheWholeFamilyGone(t *testing.T) {
	tag := sharedVolumeTag("vatt_pause")
	f := &fakeCHDevices{tree: []string{"_disk0", tag}}
	defer juicefsFakeCHDeviceTree(t, f)()
	if err := juicefsProveCHDeviceGoneForPause("/api.sock", "vatt_pause"); err != nil {
		t.Fatalf("a device that removes cleanly must prove gone: %v", err)
	}
	if len(f.removed) != 1 || f.removed[0] != tag {
		t.Fatalf("remove-device calls = %v, want exactly the attachment's device", f.removed)
	}
}

func TestPauseUnplugRefusesWhenTheDeviceIsStillAdvertised(t *testing.T) {
	tag := sharedVolumeTag("vatt_linger")
	f := &fakeCHDevices{tree: []string{tag}, linger: true}
	defer juicefsFakeCHDeviceTree(t, f)()
	err := juicefsProveCHDeviceGoneForPause("/api.sock", "vatt_linger")
	if !errors.Is(err, errJuiceFSDeviceUnplugUnproven) {
		t.Fatalf("a device still in the tree after an accepted removal must be unproven, got %v", err)
	}
}

// A ghost on a LIVE guest is the loudest possible warning: this guest's
// virtio-fs binding is already dead, so its memory image is already poisoned.
// The old code logged "will be routed around" and carried on into the snapshot.
func TestPauseUnplugTreatsAGhostAsUnproven(t *testing.T) {
	tag := sharedVolumeTag("vatt_ghosted")
	// The refusal text is what juicefsCHDeviceIsGhost (pre-existing, unchanged)
	// keys on: a remove-device that Cloud Hypervisor cannot service because the
	// restored node has no PCI device behind it.
	f := &fakeCHDevices{tree: []string{tag}, replies: map[string]string{tag: "Error removing device from the VM: Missing PCI device"}}
	defer juicefsFakeCHDeviceTree(t, f)()
	err := juicefsProveCHDeviceGoneForPause("/api.sock", "vatt_ghosted")
	if !errors.Is(err, errJuiceFSDeviceUnplugUnproven) {
		t.Fatalf("a ghost before a snapshot must be unproven, got %v", err)
	}
	if !strings.Contains(err.Error(), tag) {
		t.Fatalf("the refusal does not name the device it could not remove: %v", err)
	}
}

func TestPauseUnplugRefusesARejectedRemoval(t *testing.T) {
	tag := sharedVolumeTag("vatt_rejected")
	f := &fakeCHDevices{tree: []string{tag}, replies: map[string]string{tag: "device is busy"}}
	defer juicefsFakeCHDeviceTree(t, f)()
	if err := juicefsProveCHDeviceGoneForPause("/api.sock", "vatt_rejected"); !errors.Is(err, errJuiceFSDeviceUnplugUnproven) {
		t.Fatalf("a rejected remove-device must be unproven, got %v", err)
	}
}

// ORDERING, asserted on the source because it cannot be observed from outside:
// the stop intent has to be recorded before the eject (or the daemon's
// supervisor rebuilds the transport into the snapshot), and the daemon has to
// outlive the eject (Cloud Hypervisor is still attached to its socket until
// eject_device runs).
func TestPauseUnplugOrdersTheStopIntentTheEjectAndTheKill(t *testing.T) {
	body := funcBody(t, readSource(t, "juicefs_volumes.go"), "func juicefsUnplugForPause(")
	lock := strings.Index(body, "juicefsAttachmentLock(")
	intent := strings.Index(body, "m.stopping = true")
	eject := strings.Index(body, "juicefsProveCHDeviceGoneForPause(")
	kill := strings.Index(body, "juicefsStopVirtiofsd(")
	for name, at := range map[string]int{"attachment lock": lock, "stop intent": intent, "eject": eject, "daemon kill": kill} {
		if at < 0 {
			t.Fatalf("juicefsUnplugForPause lost its %s", name)
		}
	}
	if !(lock < intent && intent < eject && eject < kill) {
		t.Fatalf("order is lock=%d intent=%d eject=%d kill=%d; the stop intent must precede the eject and the eject must precede the kill", lock, intent, eject, kill)
	}
}

func TestQuiesceUnplugsEveryAttachmentAfterUnmountingIt(t *testing.T) {
	body := funcBody(t, readSource(t, "juicefs_volumes.go"), "func quiesceJuiceFSVolumesForPause(")
	unmount := strings.Index(body, "juicefsUnmountGuestForPause(")
	unplug := strings.Index(body, "juicefsUnplugForPause(")
	if unmount < 0 || unplug < 0 {
		t.Fatalf("the pause quiesce no longer both unmounts and unplugs: %q", body)
	}
	if unplug < unmount {
		t.Fatal("the device is unplugged before the guest mount is taken down; the unmount is what guarantees the queues are drained when the guest runs virtio_fs_remove")
	}
}

// pause.go is the only place that decides a memory image is not worth taking.
func TestPauseStopsDiskOnlyOnAnUnprovenUnplug(t *testing.T) {
	body := funcBody(t, readSource(t, "pause.go"), "func pauseAndSave(")
	at := strings.Index(body, "errJuiceFSDeviceUnplugUnproven")
	if at < 0 {
		t.Fatal("pauseAndSave does not classify errJuiceFSDeviceUnplugUnproven at all")
	}
	branch := body[at:]
	if cut := strings.Index(branch, "\n\t\t}\n"); cut > 0 {
		branch = branch[:cut]
	}
	if !strings.Contains(branch, "stopDiskOnly(") {
		t.Fatalf("an unproven unplug does not degrade to a disk-only stop: %q", branch)
	}
	if !strings.Contains(branch, "reportJuiceFSMemoryImageDiscarded(") {
		t.Fatalf("an unproven unplug discards the guest's memory without telling the control plane: %q", branch)
	}
	// The VM is coming down. Rebuilding the transport here would spend a guest
	// exec and an add-fs out of the stop's own budget on something nothing uses.
	if strings.Contains(branch, "reattachQuiescedJuiceFSVolumes(") {
		t.Fatalf("the disk-only degrade republishes an attachment into a guest it is about to tear down: %q", branch)
	}
}

// A pause that FAILS leaves the guest running, so anything the quiesce already
// took out of it has to go back.
func TestAFailedPauseRebuildsWhatTheQuiesceTookAway(t *testing.T) {
	body := funcBody(t, readSource(t, "pause.go"), "func pauseAndSave(")
	if !strings.Contains(body, "reattachQuiescedJuiceFSVolumes(sandboxID, v, juicefsTouched, \"pause/snapshot did not complete\")") {
		t.Fatal("a pause that fails after the snapshot leaves the guest without its JuiceFS attachments")
	}
	if !strings.Contains(body, "reattachQuiescedJuiceFSVolumes(sandboxID, v, juicefsTouched, \"shared-volume pause quiesce failed\")") {
		t.Fatal("a shared-volume quiesce failure leaves the already-unplugged JuiceFS attachments unplugged in a running guest")
	}
	// A DETERMINATE quiesce refusal also leaves the guest running, and it is the
	// exit that has already unmounted or unplugged the most.
	if !strings.Contains(body, "reattachQuiescedJuiceFSVolumes(sandboxID, v, juicefsTouched, \"JuiceFS pause quiesce failed\")") {
		t.Fatal("a determinate quiesce refusal leaves the running guest holding placeholders with no device behind them")
	}
	rollback := funcBody(t, readSource(t, "juicefs_volumes.go"), "func reattachQuiescedJuiceFSVolumes(")
	if !strings.Contains(rollback, "juicefsVolumes.Delete(") || !strings.Contains(rollback, "recoverJuiceFSVolumesForSandbox(") {
		t.Fatal("the rollback does not go through the ordinary start-time replay; a second, thinner rebuild path would be exercised only by this branch")
	}
	// WHAT to rebuild must come from the durable list the quiesce returned, not
	// from a scan of the in-memory registry: that map is empty for the whole
	// window after an agent restart, so a registry-driven rollback restored
	// nothing at all for a stop that landed there -- while the quiesce, which
	// reads durable state, had really unmounted and unplugged everything.
	if strings.Contains(rollback, "juicefsVolumes.Range(") {
		t.Fatal("the rollback decides what to rebuild from the in-memory registry, so it restores nothing in the window after an agent restart")
	}
	if !strings.Contains(rollback, "for _, entry := range touched") {
		t.Fatal("the rollback is not driven by the durable list the quiesce reported")
	}
}

// ── the guest-side repair, and the fence in front of it ─────────────────────

// The script is run against a fake root so the fence and the classification are
// exercised rather than described. Only the two absolute prefixes are rewritten.
func runRebindScript(t *testing.T, root, tag string) (int, string) {
	t.Helper()
	script := guestVirtiofsRebindScript(tag)
	script = strings.ReplaceAll(script, "/proc/", root+"/proc/")
	script = strings.ReplaceAll(script, "/sys/", root+"/sys/")
	cmd := exec.Command("/bin/sh", "-c", script)
	out, err := cmd.Output()
	code := 0
	var ee *exec.ExitError
	if errors.As(err, &ee) {
		code = ee.ExitCode()
	} else if err != nil {
		t.Fatalf("running the rebind script: %v", err)
	}
	return code, strings.TrimSpace(string(out))
}

type rebindFixture struct {
	root string
	n    int
}

func newRebindFixture(t *testing.T) *rebindFixture {
	t.Helper()
	f := &rebindFixture{root: t.TempDir()}
	f.write(filepath.Join("proc", "1", "mountinfo"), "24 1 253:0 / / rw - ext4 /dev/vda rw\n")
	f.mkdir(filepath.Join("sys", "fs", "virtiofs"))
	f.write(filepath.Join("sys", "bus", "pci", "drivers", "virtio-pci", "unbind"), "")
	f.write(filepath.Join("sys", "bus", "pci", "drivers", "virtio-pci", "bind"), "")
	return f
}

func (f *rebindFixture) mkdir(rel string) {
	_ = os.MkdirAll(filepath.Join(f.root, rel), 0o755)
}

func (f *rebindFixture) write(rel, body string) {
	_ = os.MkdirAll(filepath.Dir(filepath.Join(f.root, rel)), 0o755)
	_ = os.WriteFile(filepath.Join(f.root, rel), []byte(body), 0o644)
}

// instance adds one virtio-fs driver instance for tag, on a PCI function whose
// live config space reads as `vendorDevice` (raw bytes, as `od -An -tx1` prints
// them), with the given virtio device_status.
func (f *rebindFixture) instance(tag, status, vendorDevice string) string {
	f.n++
	bdf := "0000:00:0" + string(rune('0'+f.n)) + ".0"
	virtio := filepath.Join("sys", "devices", "pci0000:00", bdf, "virtio"+string(rune('0'+f.n)))
	f.mkdir(virtio)
	f.write(filepath.Join(virtio, "status"), status+"\n")
	f.write(filepath.Join("sys", "devices", "pci0000:00", bdf, "config"), vendorDevice)
	f.write(filepath.Join("sys", "bus", "pci", "devices", bdf), "")
	_ = os.Remove(filepath.Join(f.root, "sys", "bus", "pci", "devices", bdf))
	_ = os.MkdirAll(filepath.Join(f.root, "sys", "bus", "pci", "devices"), 0o755)
	_ = os.Symlink(filepath.Join(f.root, "sys", "devices", "pci0000:00", bdf), filepath.Join(f.root, "sys", "bus", "pci", "devices", bdf))
	inst := filepath.Join("sys", "fs", "virtiofs", string(rune('0'+f.n)))
	f.mkdir(inst)
	f.write(filepath.Join(inst, "tag"), tag+"\n")
	_ = os.Symlink(filepath.Join(f.root, virtio), filepath.Join(f.root, inst, "device"))
	return bdf
}

// virtio-fs is 1af4:105a, little-endian in config space.
const pciConfigVirtioFS = "\xf4\x1a\x5a\x10"
const pciConfigEmptySlot = "\xff\xff\xff\xff"

// THE FENCE. Unbinding an instance with FUSE requests outstanding blocks every
// later virtiofs mount in the guest, for the life of the guest. The only proof
// available from userspace that nothing is outstanding is that no mount
// references the instance, so a mount that does is an absolute refusal.
func TestRebindRefusesWhileAMountStillReferencesTheTag(t *testing.T) {
	f := newRebindFixture(t)
	tag := "ptsv-deadbeef"
	f.instance(tag, "0x00000000", pciConfigVirtioFS)
	f.write(filepath.Join("proc", "9", "mountinfo"),
		"41 24 0:35 / /mnt/shared rw,relatime - virtiofs "+tag+" rw\n")
	code, _ := runRebindScript(t, f.root, tag)
	if code != guestRebindExitGhostBusy {
		t.Fatalf("exit=%d, want %d (a mount references the dead instance, so it must never be unbound)", code, guestRebindExitGhostBusy)
	}
	for _, name := range []string{"unbind", "bind"} {
		body, _ := os.ReadFile(filepath.Join(f.root, "sys", "bus", "pci", "drivers", "virtio-pci", name))
		if len(body) != 0 {
			t.Fatalf("the script wrote %q to the driver's %s file despite the fence", body, name)
		}
	}
}

func TestRebindRepairsADeadInstanceWhoseSlotAnswers(t *testing.T) {
	f := newRebindFixture(t)
	tag := "ptsv-deadbeef"
	dead := f.instance(tag, "0x00000000", pciConfigVirtioFS)
	f.instance(tag, "0x0000000f", pciConfigVirtioFS) // the replacement, already probed
	code, verdict := runRebindScript(t, f.root, tag)
	if code != 0 || verdict != "rebound" {
		t.Fatalf("exit=%d verdict=%q, want 0/rebound", code, verdict)
	}
	body, _ := os.ReadFile(filepath.Join(f.root, "sys", "bus", "pci", "drivers", "virtio-pci", "bind"))
	if strings.TrimSpace(string(body)) != dead {
		t.Fatalf("the script re-bound %q, want the dead instance's function %q", strings.TrimSpace(string(body)), dead)
	}
}

// An empty slot reads back ffff:ffff. Its BAR is unmapped, so a driver reset
// against it spins; there is nothing to re-probe and it must be left alone.
func TestRebindRefusesASlotThatDoesNotAnswerAsVirtioFS(t *testing.T) {
	f := newRebindFixture(t)
	tag := "ptsv-deadbeef"
	f.instance(tag, "0x00000000", pciConfigEmptySlot)
	code, _ := runRebindScript(t, f.root, tag)
	if code != guestRebindExitNotRepairable {
		t.Fatalf("exit=%d, want %d", code, guestRebindExitNotRepairable)
	}
	body, _ := os.ReadFile(filepath.Join(f.root, "sys", "bus", "pci", "drivers", "virtio-pci", "unbind"))
	if len(body) != 0 {
		t.Fatalf("the script unbound a slot whose config space is not a virtio-fs device: %q", body)
	}
}

func TestRebindReportsAHealthyBindingWithoutTouchingAnything(t *testing.T) {
	f := newRebindFixture(t)
	tag := "ptsv-deadbeef"
	f.instance(tag, "0x0000000f", pciConfigVirtioFS)
	code, verdict := runRebindScript(t, f.root, tag)
	if code != 0 || verdict != "live" {
		t.Fatalf("exit=%d verdict=%q, want 0/live", code, verdict)
	}
}

func TestRebindRefusesAGuestItCannotInventory(t *testing.T) {
	f := newRebindFixture(t)
	_ = os.RemoveAll(filepath.Join(f.root, "sys", "fs", "virtiofs"))
	code, _ := runRebindScript(t, f.root, "ptsv-deadbeef")
	if code != guestRebindExitInventoryUnavailable {
		t.Fatalf("exit=%d, want %d", code, guestRebindExitInventoryUnavailable)
	}
}

func TestRebindScriptIsValidShellAndFencesBeforeItWrites(t *testing.T) {
	script := guestVirtiofsRebindScript("ptsv-a b")
	if out, err := exec.Command("sh", "-n", "-c", script).CombinedOutput(); err != nil {
		t.Fatalf("not valid shell: %v (%s)\n%s", err, out, script)
	}
	fence := strings.Index(script, "mountinfo")
	unbind := strings.Index(script, "virtio-pci/unbind")
	if fence < 0 || unbind < 0 || fence > unbind {
		t.Fatalf("the mountinfo fence at %d does not precede the unbind at %d", fence, unbind)
	}
	if strings.Contains(script, "umount") {
		t.Fatal("the rebind script must never unmount anything: a strict umount of a dead instance drains its queues under the driver's global mutex and never returns")
	}
}

// An exec that could not answer is not an answer to retry. The whole point of
// this step is to establish a fact before a mount is attempted.
func TestRebindTreatsAnUnansweredExecAsARefusal(t *testing.T) {
	_, err := juicefsRepairGuestVirtiofsBindingWith(
		func(string, []string, time.Duration) (any, error) { return nil, errors.New("wait failed") },
		"sbx_1", "ptsv-abc")
	if !errors.Is(err, errJuiceFSTransportPoisoned) {
		t.Fatalf("an unanswered rebind exec must fail closed, got %v", err)
	}
}

func TestRebindVerdictsAreAllTerminalAndNamed(t *testing.T) {
	for _, exit := range []int{
		guestRebindExitInventoryUnavailable, guestRebindExitGhostBusy,
		guestRebindExitNotRepairable, guestRebindExitStillDead,
	} {
		_, err := juicefsRepairGuestVirtiofsBindingWith(
			func(string, []string, time.Duration) (any, error) {
				return map[string]any{"exit_code": exit}, nil
			}, "sbx_1", "ptsv-abc")
		if !errors.Is(err, errJuiceFSTransportPoisoned) {
			t.Fatalf("verdict %d did not fail closed: %v", exit, err)
		}
		if !strings.Contains(err.Error(), "ptsv-abc") {
			t.Fatalf("verdict %d does not name the tag: %v", exit, err)
		}
	}
}

// ── the attach path commits to the repair before it mounts ─────────────────

func TestAttachReprobesBeforeMountingAndNeverUnmountsAnUnresponsiveMount(t *testing.T) {
	body := funcBody(t, readSource(t, "juicefs_volumes.go"), "func attachJuiceFSVolumeWithRootRecovery(")
	addFS := strings.Index(body, `"add-fs"`)
	rebind := strings.Index(body, "juicefsRepairGuestVirtiofsBinding(")
	mount := strings.Index(body, "mountSharedVolumeInGuest(")
	if addFS < 0 || rebind < 0 || mount < 0 {
		t.Fatal("attach lost one of add-fs / the guest re-probe / the guest mount")
	}
	if !(addFS < rebind && rebind < mount) {
		t.Fatalf("order is add-fs=%d rebind=%d mount=%d; the device must exist before the guest can re-probe it, and the guest must have re-probed before the tag is mounted", addFS, rebind, mount)
	}
	if !strings.Contains(body, "errSharedVolumeGuestMountUnresponsive") {
		t.Fatal("attach does not distinguish an unresponsive mount, so its rollback would ask the guest to unmount one — the operation that wedges every later virtiofs mount in that guest")
	}
}

func TestStartDiscardsAPoisonedMemoryImageAndSaysSo(t *testing.T) {
	src := readSource(t, "main.go")
	at := strings.Index(src, "errJuiceFSTransportPoisoned")
	if at < 0 {
		t.Fatal("the start handler does not recognise a poisoned transport")
	}
	branch := src[at : at+2000]
	for _, required := range []string{"markStopSnapDiskOnly(", "postJuiceFSTransportEvent(", "juicefsAttachmentStateReports("} {
		if !strings.Contains(branch, required) {
			t.Fatalf("a poisoned start does not %s; without it the tenant retries into the same dead binding for ever, and the attachment row still reads attached: %q", required, branch)
		}
	}
}

// ── the failure is visible ──────────────────────────────────────────────────

func TestAttachmentReportsMarkAPoisonedAttachmentFailedInPlace(t *testing.T) {
	previous := juicefsAttachmentRoot
	juicefsAttachmentRoot = t.TempDir()
	defer func() { juicefsAttachmentRoot = previous }()

	write := func(id, recoveryState, recoveryError string) {
		state := juicefsAttachmentState{
			Meta: juicefsAttachmentMeta{
				AttachmentID: id, VolumeID: "vol_1", OrganizationID: "org_1", SandboxID: "sbx_1",
				MountPath: "/mnt/shared", Mode: "rw", AttachEpoch: 4,
			},
			RecoveryState: recoveryState,
			RecoveryError: recoveryError,
		}
		if err := writeJuiceFSJSON(juicefsAttachmentStatePath(id), state); err != nil {
			t.Fatal(err)
		}
	}
	write("vatt_ok", "active", "")
	write("vatt_dead", "transport_poisoned", "the restored guest holds a dead virtio-fs binding")

	failed := juicefsAttachmentStateReports("sbx_1", true)
	if len(failed) != 1 || failed[0]["attachmentId"] != "vatt_dead" || failed[0]["state"] != "failed" {
		t.Fatalf("failure-only reports = %v; only the poisoned attachment may be reported failed", failed)
	}
	if msg, _ := failed[0]["error"].(string); !strings.Contains(msg, "/mnt/shared") || !strings.Contains(msg, "cold-boot") {
		t.Fatalf("the failure does not name the mount path and the recovery: %q", msg)
	}
	if failed[0]["attachEpoch"] != int64(4) {
		t.Fatalf("the report is not fenced to the attach epoch: %v", failed[0]["attachEpoch"])
	}

	all := juicefsAttachmentStateReports("sbx_1", false)
	states := map[string]any{}
	for _, r := range all {
		states[r["attachmentId"].(string)] = r["state"]
	}
	if states["vatt_ok"] != "attached" || states["vatt_dead"] != "failed" {
		t.Fatalf("a successful start must reaffirm what it published and keep what it could not: %v", states)
	}
}

func TestMarkStopSnapDiskOnlyKeepsEverythingButTheMemoryImage(t *testing.T) {
	previous := dataRoot
	dataRoot = t.TempDir()
	defer func() { dataRoot = previous }()
	snapDir := filepath.Join(dataRoot, "vms", "sbx_1", "stop-snap")
	if err := os.MkdirAll(snapDir, 0o755); err != nil {
		t.Fatal(err)
	}
	original := stopSnapMeta{IP: "10.42.0.9", Mac: "02:00:00:00:00:09", Tap: "pt-tap-77", Cpu: 2, RamMb: 512, Cid: 77}
	raw, _ := json.Marshal(original)
	if err := os.WriteFile(filepath.Join(snapDir, "stop-meta.json"), raw, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := markStopSnapDiskOnly("sbx_1"); err != nil {
		t.Fatal(err)
	}
	var got stopSnapMeta
	out, err := os.ReadFile(filepath.Join(snapDir, "stop-meta.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(out, &got); err != nil {
		t.Fatal(err)
	}
	if !got.DiskOnly {
		t.Fatal("the poisoned memory image was not discarded, so the tenant's retry restores the same dead binding")
	}
	original.DiskOnly = true
	if got != original {
		t.Fatalf("discarding the memory image changed something else: %+v vs %+v", got, original)
	}
}

// ── the regression this file did not catch the first time ───────────────────

// THE FIX SHIPPED A WORSE BUG THAN THE ONE IT FIXED, AND THIS IS IT.
//
// The post-mount liveness proof was spliced on as `mount … && probe`, and `&&`
// binds only the FIRST command of the probe. So when mount(8) failed, the probe
// was skipped but `rc=$?` still ran — capturing mount(8)'s status — and the
// probe's own `if [ "$rc" -ne 0 ]` then reported it as the terminal "this
// mount's transport is gone" verdict.
//
// mount(8) exit 32 on a first attempt is not a failure at all: Cloud Hypervisor
// returns from add-fs once the PCI device is ADVERTISED, slightly before the
// guest driver accepts the tag, which is the entire reason the caller retries.
// On hardware this turned every fresh attach on a cold-booted guest into a
// permanent refusal: `volume.juicefs_attach` failed, the attachment ended
// `failed`, and no sandbox with a JuiceFS volume could start.
//
// mount(8) reports its own exit status. Nothing downstream may overwrite it.
func TestAFailedMountReportsMountsOwnStatusAndNeverAVerdictAboutTheTransport(t *testing.T) {
	for _, state := range []string{
		"/dev/vda / ext4 rw 0 0\n",                                   // nothing at the path
		"/dev/vda / ext4 rw 0 0\npt-held /mnt/shared tmpfs ro 0 0\n", // the pause placeholder
	} {
		for _, prior := range []bool{false, true} {
			dir := t.TempDir()
			table := filepath.Join(dir, "mounts")
			if err := os.WriteFile(table, []byte(state), 0o600); err != nil {
				t.Fatal(err)
			}
			for name, body := range map[string]string{
				// The device-probe race, exactly as mount(8) reports it.
				"mount":  "#!/bin/sh\necho 'unknown filesystem type' >&2\nexit 32\n",
				"mkdir":  "#!/bin/sh\nexit 0\n",
				"umount": "#!/bin/sh\nexit 0\n",
				"ls":     "#!/bin/sh\nexit 0\n",
			} {
				if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o755); err != nil {
					t.Fatal(err)
				}
			}
			script := strings.ReplaceAll(guestPublishScript("/mnt/shared", "ptsv-new", "rw", prior), "/proc/mounts", table)
			cmd := exec.Command("sh", "-c", script)
			cmd.Env = append(os.Environ(), "PATH="+dir+":"+os.Getenv("PATH"))
			out, _ := cmd.CombinedOutput()
			code := cmd.ProcessState.ExitCode()
			if code != 32 {
				t.Fatalf("prior=%v state=%q: exit=%d, want mount(8)'s own 32 — anything else turns the ordinary device-probe race into a diagnosis the retry loop will not retry (out=%s)",
					prior, state, code, out)
			}
		}
	}
}

// A first publication has no prior instance in the guest for the tag, so the
// dead-binding verdict is unreachable there by construction. An unanswering
// mount on that path is "has not answered yet", and the caller retries.
func TestAFirstPublicationCanNeverDiagnoseADeadBinding(t *testing.T) {
	dir := t.TempDir()
	table := filepath.Join(dir, "mounts")
	if err := os.WriteFile(table, []byte("/dev/vda / ext4 rw 0 0\nptsv-new /mnt/shared virtiofs rw 0 0\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	for name, body := range map[string]string{
		"ls":     "#!/bin/sh\nsleep 30\n", // never answers
		"mount":  "#!/bin/sh\nexit 0\n",
		"mkdir":  "#!/bin/sh\nexit 0\n",
		"umount": "#!/bin/sh\nexit 0\n",
	} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	run := func(prior bool) int {
		script := strings.ReplaceAll(guestPublishScript("/mnt/shared", "ptsv-new", "rw", prior), "/proc/mounts", table)
		script = strings.ReplaceAll(script, "timeout 2 ls", "timeout 1 ls")
		cmd := exec.Command("sh", "-c", script)
		cmd.Env = append(os.Environ(), "PATH="+dir+":"+os.Getenv("PATH"))
		_, _ = cmd.CombinedOutput()
		return cmd.ProcessState.ExitCode()
	}
	if got := run(false); got != guestPublishExitFreshMountSilent {
		t.Fatalf("first publication: exit=%d want %d — a tag this guest has never been given cannot be bound to a corpse", got, guestPublishExitFreshMountSilent)
	}
	if got := run(true); got != guestPublishExitMountUnresponsive {
		t.Fatalf("republication: exit=%d want %d — this is the dead-binding case and it must stay terminal", got, guestPublishExitMountUnresponsive)
	}
}

// The probe retries inside the guest, so a mount that is merely settling is not
// condemned by a single shot.
func TestTheProbeGivesASettlingMountMoreThanOneChance(t *testing.T) {
	dir := t.TempDir()
	table := filepath.Join(dir, "mounts")
	if err := os.WriteFile(table, []byte("/dev/vda / ext4 rw 0 0\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	counter := filepath.Join(dir, "n")
	for name, body := range map[string]string{
		// Answers only on the third ask, like a mount whose FUSE_INIT is still
		// in flight when the first getattr arrives.
		"ls":     "#!/bin/sh\nn=$(cat " + counter + " 2>/dev/null || echo 0)\nn=$((n+1))\necho $n > " + counter + "\n[ $n -ge 3 ] || exit 1\nexit 0\n",
		"mount":  "#!/bin/sh\nexit 0\n",
		"mkdir":  "#!/bin/sh\nexit 0\n",
		"umount": "#!/bin/sh\nexit 0\n",
	} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	script := strings.ReplaceAll(guestPublishScript("/mnt/shared", "ptsv-new", "rw", true), "/proc/mounts", table)
	cmd := exec.Command("sh", "-c", script)
	cmd.Env = append(os.Environ(), "PATH="+dir+":"+os.Getenv("PATH"))
	out, _ := cmd.CombinedOutput()
	if code := cmd.ProcessState.ExitCode(); code != 0 {
		t.Fatalf("exit=%d, want 0: a mount that answers on the third ask is a mount that answered (out=%s)", code, out)
	}
}

// The weaker verdict is retried, bounded, and never becomes a poisoned
// transport — but it still keeps the one rollback rule it shares with the
// terminal one.
func TestASilentFreshMountIsRetriedBoundedAndNeverPoisoned(t *testing.T) {
	calls, sleeps := 0, 0
	execFn := func(string, []string, time.Duration) (any, error) {
		calls++
		return map[string]any{"exit_code": guestPublishExitFreshMountSilent}, nil
	}
	err := mountSharedVolumeInGuestWith(execFn, func(time.Duration) { sleeps++ }, "sbx_1", "/mnt/shared", "ptsv-new", "rw", 25, false)
	if err == nil {
		t.Fatal("a mount that never answered was reported as published")
	}
	if calls != guestPublishMaxSilentProbes {
		t.Fatalf("calls=%d want %d: the silent probe must be retried, and bounded", calls, guestPublishMaxSilentProbes)
	}
	if sleeps != guestPublishMaxSilentProbes-1 {
		t.Fatalf("sleeps=%d want %d", sleeps, guestPublishMaxSilentProbes-1)
	}
	if !errors.Is(err, errSharedVolumeGuestMountSilent) {
		t.Fatalf("the caller cannot tell its rollback not to unmount: %v", err)
	}
	if errors.Is(err, errSharedVolumeGuestMountUnresponsive) {
		t.Fatal("a mount that has not answered yet must not carry the dead-binding sentinel; that is what fails the attachment closed")
	}
}

// Half a minute of silence on a tag this host HAS published into this guest
// before is the dead-binding case, and it has to keep failing closed — that is
// what discards the poisoned memory image so the next start cold-boots. The
// evidence is identical; only the interpretation differs, and it differs on the
// one fact that settles it.
func TestTheSameSilenceIsADeadBindingOnceTheTagHasBeenPublishedBefore(t *testing.T) {
	execFn := func(string, []string, time.Duration) (any, error) {
		return map[string]any{"exit_code": guestPublishExitFreshMountSilent}, nil
	}
	err := mountSharedVolumeInGuestWith(execFn, func(time.Duration) {}, "sbx_1", "/mnt/shared", "ptsv-new", "rw", 25, true)
	if !errors.Is(err, errSharedVolumeGuestMountUnresponsive) {
		t.Fatalf("a republication that never answered must fail closed: %v", err)
	}
	if !strings.Contains(err.Error(), "/mnt/shared") {
		t.Fatalf("the refusal does not name the path: %v", err)
	}
}

// Both sentinels mean "do not ask the guest to unmount", and only one of them
// means "fail this attachment closed".
func TestOnlyTheDeadBindingVerdictPoisonsTheAttachment(t *testing.T) {
	body := funcBody(t, readSource(t, "juicefs_volumes.go"), "func attachJuiceFSVolumeWithRootRecovery(")
	if !strings.Contains(body, "errors.Is(err, errSharedVolumeGuestMountUnresponsive) && !errors.Is(err, errSharedVolumeGuestMountSilent)") {
		t.Fatal("the rollback does not skip the guest unmount for BOTH unanswered-mount verdicts")
	}
	poison := strings.Index(body, "juicefsFailClosedOnPoisonedTransport(m, fmt.Errorf")
	if poison < 0 {
		t.Fatal("the dead-binding verdict no longer fails the attachment closed")
	}
	guard := body[strings.LastIndex(body[:poison], "if errors.Is("):poison]
	if !strings.Contains(guard, "errSharedVolumeGuestMountUnresponsive") || strings.Contains(guard, "errSharedVolumeGuestMountSilent") {
		t.Fatalf("a mount that has not answered yet is being failed closed as a dead binding: %q", guard)
	}
	if !strings.Contains(body, "durableIdentity || ghostRepair") {
		t.Fatal("attach no longer tells the guest script whether this tag has ever been published into this guest, so a first attach can diagnose a ghost it cannot have")
	}
}

// A CONDEMNED IMAGE MUST BE CONDEMNED EVERYWHERE, NOT JUST HERE.
//
// stop-meta.json lives in this host's jail directory, so the disk-only flag
// binds only a start that lands back on this host. A start scheduled onto a
// DIFFERENT host never reads it: the control plane hands that host its
// snap-refs and it pulls the image out of object storage with
// sandbox.fetch_snap. So condemning an image locally while leaving those
// pointers live is precisely how the poisoned image comes back -- on a fresh
// host, restoring the same dead virtio-fs binding the discard existed to escape.
//
// The freshness guard does not cover it either: it compares
// snap_refs_uploaded_at against stopped_at, and a failed start KEEPS the
// existing stopped_at (COALESCE, api/hosts.ts), so refs written by the last
// successful stop still read as fresh afterwards.
func TestCondemningAMemoryImageAlsoClearsItsControlPlanePointers(t *testing.T) {
	body := funcBody(t, readSource(t, "pause.go"), "func markStopSnapDiskOnly(")
	if !strings.Contains(body, "postSnapRefsCleared(sandboxID)") {
		t.Fatal("a poisoned memory image is discarded locally but its control-plane snap-refs stay live, so a cross-host start fetches it from object storage and restores the same dead binding")
	}
	// Before the local flag: the pointers carry the cross-host blast radius, and
	// a failure writing the flag must not skip clearing them.
	if strings.Index(body, "postSnapRefsCleared(sandboxID)") > strings.Index(body, "os.ReadFile(path)") {
		t.Fatal("the snap-refs clear is behind the local stop-meta read, so a sandbox with no readable stop-meta keeps its poisoned pointers")
	}
	// Best-effort, exactly like the stopDiskOnly twin: the control plane's own
	// ownership fence decides whether the clear is allowed, and a transport
	// failure here must not turn a recoverable start into a hard error.
	if !strings.Contains(body, "log.Printf(") {
		t.Fatal("a failed snap-refs clear is silent; an operator cannot tell the poisoned image is still reachable cross-host")
	}
}

// The twin that was always correct, pinned so the two cannot drift apart.
func TestADiskOnlyStopAlsoClearsItsPointers(t *testing.T) {
	body := funcBody(t, readSource(t, "pause.go"), "func stopDiskOnly(")
	if !strings.Contains(body, "postSnapRefsCleared(sandboxID)") {
		t.Fatal("a disk-only stop no longer clears its snap-refs; a cross-host resume would restore pre-stop memory")
	}
}
