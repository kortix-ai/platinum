package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The prod us-east OVH host's NIC flag (2026-12-27): 850 Mb/s, no fair sharing.
func setOVHRateEnv(t *testing.T) {
	t.Helper()
	setVMRateEnv(t, "850", "200", "10000")
	t.Setenv(envNetFairLinkMbps, "")
	fairActive.Store(nil)
}

// A sandbox whose org has its own NIC cap gets it as CH's --net bucket at cold
// boot; its disks keep the host's; a sandbox without one gets today's argv.
func TestOrgNetCapReplacesTheHostsOnColdBoot(t *testing.T) {
	setOVHRateEnv(t)
	noteFor(t, "sandbox.create", "sbx_net", `{"sandboxId":"sbx_net","netLimits":{"mbps":2000}}`)
	noteFor(t, "sandbox.create", "sbx_plain", `{"sandboxId":"sbx_plain"}`)

	host := vmRateLimitsFromEnv()
	got := vmRateLimitsFor("sbx_net")
	if got.NetMbps != 2000 || got.DiskMBps != host.DiskMBps || got.DiskIOPS != host.DiskIOPS || got.DiskBurstS != host.DiskBurstS {
		t.Fatalf("got %+v, want net 2000 and the host's disks (%+v)", got, host)
	}
	if spec, want := chNetSpec(rlTap, rlMac, got), "tap="+rlTap+",mac="+rlMac+",bw_size=250000000,bw_refill_time=1000"; spec != want {
		t.Errorf("--net %q, want %q", spec, want)
	}
	if a, b := withDiskRateLimits([]string{rlRoot}, got), withDiskRateLimits([]string{rlRoot}, host); strings.Join(a, " ") != strings.Join(b, " ") {
		t.Errorf("a NIC-only override changed the disks: %q vs %q", a, b)
	}
	if plain := vmRateLimitsFor("sbx_plain"); plain != host {
		t.Errorf("a sandbox without limits got %+v, want the host's %+v", plain, host)
	}
}

// Lower than the host is honoured too (down to the floor); 0, negative,
// fractions and strings keep the host's cap; out of range clamps into
// 100..10000; it rides beside diskLimits, each object read on its own.
func TestOrgNetCapFieldByField(t *testing.T) {
	setOVHRateEnv(t)
	for _, tc := range []struct {
		name, payload string
		net, mbps     uint64
	}{
		{"higher", `"netLimits":{"mbps":2000}`, 2000, 200},
		{"lower", `"netLimits":{"mbps":300}`, 300, 200},
		{"below the floor: clamped", `"netLimits":{"mbps":5}`, 100, 200},
		{"past the ceiling: clamped", `"netLimits":{"mbps":1000001}`, 10000, 200},
		{"past uint64: clamped", `"netLimits":{"mbps":99999999999999999999999}`, 10000, 200},
		{"zero is the host's", `"netLimits":{"mbps":0}`, 850, 200},
		{"negative", `"netLimits":{"mbps":-5}`, 850, 200},
		{"fraction", `"netLimits":{"mbps":1.5}`, 850, 200},
		{"string", `"netLimits":{"mbps":"2000"}`, 850, 200},
		{"null", `"netLimits":null`, 850, 200},
		{"with disk limits", `"diskLimits":{"mbps":2000},"netLimits":{"mbps":1000}`, 1000, 2000},
		{"a disk object's mbps is never the NIC's", `"diskLimits":{"mbps":2000}`, 850, 2000},
		{"a NIC object's mbps is never the disk's", `"netLimits":{"mbps":3000}`, 3000, 200},
	} {
		t.Run(tc.name, func(t *testing.T) {
			noteFor(t, "sandbox.start", "sbx_t", `{"sandboxId":"sbx_t",`+tc.payload+`}`)
			if l := vmRateLimitsFor("sbx_t"); l.NetMbps != tc.net || l.DiskMBps != tc.mbps {
				t.Errorf("got %+v, want net %d, disk %d MB/s", l, tc.net, tc.mbps)
			}
		})
	}
}

// Restores (stop-snap resume, clone/template restore) set the NIC's limiter to
// the org's cap, exactly where the host's goes; without an override the
// rewrite is today's, byte for byte.
func TestOrgNetCapReachesRestoreRewrites(t *testing.T) {
	setOVHRateEnv(t)
	noteFor(t, "sandbox.restore_clone", "sbx_net", `{"sandboxId":"sbx_net","netLimits":{"mbps":1000}}`)
	const wantNet = `{"bandwidth":{"one_time_burst":0,"refill_time":1000,"size":125000000},"ops":null}`
	const hostDisk = `{"bandwidth":{"one_time_burst":0,"refill_time":1000,"size":200000000},"ops":{"one_time_burst":0,"refill_time":1000,"size":10000}}`

	cfg := filepath.Join(t.TempDir(), "config.json")
	if err := os.WriteFile(cfg, []byte(rlSnapConfig), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := rewriteSnapConfigForRestore(cfg, vmRateLimitsFor("sbx_net")); err != nil {
		t.Fatal(err)
	}
	b, _ := os.ReadFile(cfg)
	c := decodeRL(t, b)
	if got := rlOf(t, c["net"].([]any)[0]); got != wantNet {
		t.Errorf("stop-snap resume NIC = %s, want the org's %s", got, wantNet)
	}
	if got := rlOf(t, c["disks"].([]any)[0]); got != hostDisk {
		t.Errorf("stop-snap resume disk = %s, want the host's %s", got, hostDisk)
	}

	out, err := patchSnapshotConfig([]byte(rlSnapConfig), "02:42:00:00:00:01", "02:42:00:00:09:09", "pt-tap-9", "/x/clone.ext4", "/x/vsock.sock", vmRateLimitsFor("sbx_net"))
	if err != nil {
		t.Fatal(err)
	}
	if got := rlOf(t, decodeRL(t, out)["net"].([]any)[0]); got != wantNet {
		t.Errorf("clone restore NIC = %s, want the org's %s", got, wantNet)
	}
	x, _ := patchSnapshotConfig([]byte(rlSnapConfig), "02:42:00:00:00:01", "02:42:00:00:09:09", "pt-tap-9", "/x/clone.ext4", "/x/vsock.sock", vmRateLimitsFor("sbx_other"))
	y, _ := patchSnapshotConfig([]byte(rlSnapConfig), "02:42:00:00:00:01", "02:42:00:00:09:09", "pt-tap-9", "/x/clone.ext4", "/x/vsock.sock", vmRateLimitsFromEnv())
	if string(x) != string(y) {
		t.Error("no override: the clone config differs from the host-flag rewrite")
	}
}

// While fair sharing is active its tc classes own every guest's rate: CH's
// bucket stays the guest budget for a cap above it, and a cap below it lowers
// the bucket. Off again, the org's cap is back.
func TestOrgNetCapYieldsToFairSharing(t *testing.T) {
	setFairEnv(t, "1050", "", "", "", "500")
	fakeTC(t, nil)
	noteFor(t, "sandbox.create", "sbx_net", `{"sandboxId":"sbx_net","netLimits":{"mbps":3000}}`)
	noteFor(t, "sandbox.create", "sbx_slow", `{"sandboxId":"sbx_slow","netLimits":{"mbps":200}}`)
	fairActive.Store(fairShareFromEnv())
	if got := vmRateLimitsFor("sbx_net").NetMbps; got != 892 {
		t.Errorf("fair sharing active: bucket %d, want the 892 guest budget", got)
	}
	if got := vmRateLimitsFor("sbx_slow").NetMbps; got != 200 {
		t.Errorf("fair sharing active, a lower org cap: bucket %d, want the org's 200", got)
	}
	fairActive.Store(nil)
	if got := vmRateLimitsFor("sbx_net").NetMbps; got != 3000 {
		t.Errorf("fair sharing off: bucket %d, want the org's 3000", got)
	}
}

// The override lives for the VM: a start without netLimits forgets it; after a
// host-agent restart the stored file still gives it; delete forgets it; a
// NIC-only override never changes the guest guard's install (sized to the disk).
func TestOrgNetCapLifetimeAndStore(t *testing.T) {
	setOVHRateEnv(t)
	useTempDataRoot(t)
	noteFor(t, "sandbox.create", "sbx_n", `{"sandboxId":"sbx_n","netLimits":{"mbps":1000}}`)
	restartAgent()
	if got := vmRateLimitsFor("sbx_n"); got.NetMbps != 1000 || got.DiskMBps != 200 {
		t.Fatalf("after a host-agent restart got %+v, want net 1000 (disks the host's)", got)
	}
	raw, err := os.ReadFile(diskLimitsFile("sbx_n"))
	if err != nil || !strings.Contains(string(raw), `"netMbps":1000`) {
		t.Fatalf("store %s = %q (%v), want netMbps 1000", diskLimitsFile("sbx_n"), raw, err)
	}
	if got := voldGuestDiskBps("sbx_n"); got != 0 {
		t.Errorf("vold for a NIC-only override = %d B/s, want 0 (the host's disk rate)", got)
	}
	plain := guestBaselineScript("sbx_plain_baseline")
	if got := guestBaselineScript("sbx_n"); got != plain {
		t.Error("a NIC-only override changed the guest baseline (pt-guard is sized to the disk rate)")
	}

	noteSandboxDiskLimits("sandbox.start", "sbx_n", json.RawMessage(`{"sandboxId":"sbx_n"}`))
	restartAgent()
	if got := vmRateLimitsFor("sbx_n"); got != vmRateLimitsFromEnv() {
		t.Errorf("a start without netLimits kept the cap: %+v", got)
	}
	noteFor(t, "sandbox.start", "sbx_n", `{"sandboxId":"sbx_n","netLimits":{"mbps":2000}}`)
	forgetSandboxDiskLimits("sbx_n")
	restartAgent()
	if _, err := os.Stat(diskLimitsFile("sbx_n")); !os.IsNotExist(err) {
		t.Errorf("forget left %s (err %v)", diskLimitsFile("sbx_n"), err)
	}
}

// A stored file is clamped like a payload: a planted or hand-edited 1 Mb/s or
// 1 Tb/s reads as the floor or the ceiling.
func TestOrgNetCapStoredValuesAreClamped(t *testing.T) {
	for _, tc := range []struct {
		raw  string
		want uint64
		ok   bool
	}{
		{`{"mbps":0,"iops":0,"netMbps":1}`, 100, true},
		{`{"netMbps":1000000}`, 10000, true},
		{`{"mbps":2000}`, 0, true},
		{`{"netMbps":0}`, 0, false},
	} {
		o, ok := parseDiskLimits(json.RawMessage(tc.raw))
		if o.NetMbps != tc.want || ok != tc.ok {
			t.Errorf("%s: got %+v ok=%v, want netMbps %d ok=%v", tc.raw, o, ok, tc.want, tc.ok)
		}
	}
}
