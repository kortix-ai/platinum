package main

// The data-disk headroom floor: the host must stop adding bytes it can defer
// (backup staging, cas-warmer prefetch) before the disk reaches 100% under
// running guests, and a backup it defers for that reason must not page.

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

const tib = int64(1) << 40

// The reserve line must never sit below the control plane's 90% placement
// line (hostHealthGate), or a host would keep receiving sandboxes while its
// caches are already refused.
func TestDataDiskReserveBytes(t *testing.T) {
	for _, c := range []struct {
		name        string
		total, want int64
	}{
		{"prod 6.8 TiB: 6%", 68 * tib / 10, 68 * tib / 10 * 6 / 100},
		{"rig 840 GiB: 6%", 840 * gib, 840 * gib * 6 / 100},
		{"200 GiB: 16 GiB floor", 200 * gib, 16 * gib},
		{"100 GiB: 10% cap", 100 * gib, 10 * gib},
	} {
		got := dataDiskReserveBytes(c.total)
		if got != c.want {
			t.Errorf("%s: reserve = %d, want %d", c.name, got, c.want)
		}
		if v := volumeCacheReserveBytes(c.total); v <= got {
			t.Errorf("%s: volume caches must yield before core caches (volume line %d <= reserve %d)", c.name, v, got)
		}
		if got*100 > c.total*10 {
			t.Errorf("%s: reserve %d is above 10%% of %d: its line would sit below the 90%% placement gate", c.name, got, c.total)
		}
	}
}

func TestDataDiskHeadroomShortfall(t *testing.T) {
	cases := []struct {
		name               string
		avail, total, need int64
		refused            bool
	}{
		// prod host: 6.8 TiB, reserve ~418 GiB
		{"prod fits", 500 * gib, 68 * tib / 10, 50 * gib, false},
		{"prod crosses floor", 450 * gib, 68 * tib / 10, 50 * gib, true},
		{"prod already full", 28 << 10, 68 * tib / 10, 0, true},
		// rig host: 840 GiB, reserve ~50 GiB
		{"rig fits", 60 * gib, 840 * gib, 2 * gib, false},
		{"rig under floor", 40 * gib, 840 * gib, 0, true},
	}
	for _, c := range cases {
		got := dataDiskHeadroomShortfall(c.avail, c.total, c.need)
		if (got > 0) != c.refused {
			t.Errorf("%s: shortfall = %d, refused want %v", c.name, got, c.refused)
		}
	}
	// ~18 GiB short on the prod crossing case.
	if got := dataDiskHeadroomShortfall(450*gib, 68*tib/10, 50*gib) / gib; got < 17 || got > 19 {
		t.Errorf("prod crossing shortfall = %d GiB, want ~18", got)
	}
}

const gib = int64(1) << 30

func withDataRoot(t *testing.T, dir string) {
	t.Helper()
	prev := dataRoot
	dataRoot = dir
	t.Cleanup(func() { dataRoot = prev })
}

func TestDataDiskHeadroomErr_RealStatfs(t *testing.T) {
	dir := t.TempDir()
	withDataRoot(t, dir)
	var st syscall.Statfs_t
	if err := syscall.Statfs(dir, &st); err != nil {
		t.Fatal(err)
	}
	total := int64(st.Blocks) * int64(st.Bsize)
	avail := int64(st.Bavail) * int64(st.Bsize)
	if avail <= dataDiskReserveBytes(total)+gib {
		t.Skipf("test filesystem already near the floor (%d of %d bytes free)", avail, total)
	}
	if err := dataDiskHeadroomErr(0, "backup sbx_x"); err != nil {
		t.Fatalf("an empty write on a roomy disk was refused: %v", err)
	}
	if dataDiskBelowHeadroom() {
		t.Fatal("a roomy disk reads as below the floor")
	}
	err := dataDiskHeadroomErr(total, "backup sbx_x")
	if !errors.Is(err, errDataDiskHeadroom) {
		t.Fatalf("a write the size of the whole disk was not refused: %v", err)
	}
	if !strings.HasPrefix(err.Error(), dataDiskHeadroomDeferralPrefix) {
		t.Fatalf("deferral lost its classifier prefix: %q", err.Error())
	}
	if !isDataDiskHeadroomDeferral("sandbox.backup", err.Error()) {
		t.Fatal("the host's own deferral message is not classified as a deferral")
	}
}

func TestDataDiskHeadroom_UnknownStatfsAllows(t *testing.T) {
	withDataRoot(t, filepath.Join(t.TempDir(), "does-not-exist"))
	if err := dataDiskHeadroomErr(1<<40, "backup sbx_x"); err != nil {
		t.Fatalf("an unreadable disk must not refuse work: %v", err)
	}
	if dataDiskBelowHeadroom() {
		t.Fatal("an unreadable disk reads as below the floor")
	}
}

func TestIsDataDiskHeadroomDeferral(t *testing.T) {
	msg := dataDiskHeadroomDeferralPrefix + "backup sbx_x: 1 GiB free"
	if !isDataDiskHeadroomDeferral("sandbox.backup", msg) {
		t.Error("backup deferral not classified")
	}
	if isDataDiskHeadroomDeferral("sandbox.archive", msg) {
		t.Error("classifier must be scoped to sandbox.backup")
	}
	if isDataDiskHeadroomDeferral("sandbox.backup", "backup rootfs integrity gate (FROZEN capture — this is real): refusing") {
		t.Error("a frozen-capture refusal is not a deferral")
	}
	if isDataDiskHeadroomDeferral("sandbox.backup", "") {
		t.Error("empty message classified")
	}
}

func TestAllocatedBytesCountsBlocksNotApparentSize(t *testing.T) {
	p := filepath.Join(t.TempDir(), "sparse")
	f, err := os.Create(p)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Truncate(1 << 30); err != nil {
		t.Fatal(err)
	}
	f.Close()
	if got := allocatedBytes(p); got >= 1<<30 {
		t.Fatalf("sparse 1 GiB file counted as %d bytes allocated", got)
	}
	if got := allocatedBytes(filepath.Join(t.TempDir(), "missing")); got != 0 {
		t.Fatalf("missing file = %d, want 0", got)
	}
}

func mainGoCode(t *testing.T) string {
	t.Helper()
	b, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	var out strings.Builder
	for _, line := range strings.Split(string(b), "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "//") {
			continue
		}
		out.WriteString(line)
		out.WriteByte('\n')
	}
	return out.String()
}

func TestBackupHandlerChecksHeadroomBeforeStaging(t *testing.T) {
	src := mainGoCode(t)
	start := strings.Index(src, "case \"sandbox.backup\":")
	if start < 0 {
		t.Fatal("sandbox.backup handler not found")
	}
	end := strings.Index(src[start:], "\n\tcase \"sandbox.restore_from_backup\":")
	if end < 0 {
		t.Fatal("end of sandbox.backup handler not found")
	}
	h := src[start : start+end]
	gate := strings.Index(h, "dataDiskHeadroomErr(")
	if gate < 0 {
		t.Fatal("sandbox.backup does not check the data-disk headroom floor")
	}
	slot := strings.Index(h, "acquireArchiveSlot()")
	clone := strings.Index(h, `"cp", "--reflink=always", liveRootfs`)
	if slot < 0 || clone < 0 {
		t.Fatalf("handler shape changed (slot=%d clone=%d); update this test", slot, clone)
	}
	if gate > slot || gate > clone {
		t.Fatal("headroom check must come before the archive slot and the reflink clone")
	}
}

func TestWarmerThrottlesOnHeadroom(t *testing.T) {
	src := mainGoCode(t)
	i := strings.Index(src, "cas.NewWarmerWithMaterializer(")
	if i < 0 {
		t.Fatal("warmer construction not found")
	}
	closure := src[i:]
	closure = closure[:strings.Index(closure, "}, casMat)")]
	if !strings.Contains(closure, "warmerDisk.throttle()") {
		t.Fatal("cas-warmer throttle does not stop optional prefetch before reclaim")
	}
}

func TestWarmerDiskGatePressureAndRecovery(t *testing.T) {
	g := &warmerDiskGate{}
	for _, step := range []struct {
		used          int
		known, paused bool
	}{
		{79, true, false}, {80, true, true}, {79, true, true},
		{76, true, true}, {0, false, true}, {75, true, false},
		{0, false, true}, {76, true, false}, {95, true, true},
		{65, true, false},
	} {
		if got := g.update(step.used, step.known); got != step.paused {
			t.Fatalf("used=%d known=%t: paused=%t want %t", step.used, step.known, got, step.paused)
		}
	}
}

func TestPageGateSkipsHeadroomDeferral(t *testing.T) {
	src := mainGoCode(t)
	i := strings.Index(src, "!isTenantBuildInputFault(")
	if i < 0 {
		t.Fatal("page gate not found")
	}
	gate := src[i:]
	gate = gate[:strings.Index(gate, "{")]
	if !strings.Contains(gate, "!isDataDiskHeadroomDeferral(") {
		t.Fatal("a headroom deferral still pages from the host")
	}
}
