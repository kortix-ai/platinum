package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// setVMRateEnv sets the three PT_VM_* flags for one test ("" unsets).
func setVMRateEnv(t *testing.T, netMbps, diskMBps, diskIOPS string) {
	t.Helper()
	t.Setenv(envVMNetMbps, netMbps)
	t.Setenv(envVMDiskMBps, diskMBps)
	t.Setenv(envVMDiskIOPS, diskIOPS)
	t.Setenv(envVMDiskBurstS, "")
}

const (
	rlTap  = "pt-tap-123456"
	rlMac  = "02:42:00:00:01:02"
	rlRoot = "path=/var/platinum/data/vms/sbx/rootfs.ext4,readonly=off,image_type=raw,num_queues=4,queue_size=256"
	rlVol  = "path=/var/platinum/data/vms/sbx/vol/v1,readonly=off,image_type=raw,direct=on,num_queues=4,queue_size=256,id=vol-v1,serial=pt-vol-v1"
)

// Off — unset, empty, "0", or any value that is not a usable number — must be
// exactly today's CH arguments, byte for byte.
func TestVMRateLimitsOffLeavesCHArgsByteForByte(t *testing.T) {
	for _, tc := range []struct{ name, net, mbps, iops string }{
		{"unset", "", "", ""},
		{"zero", "0", "0", "0"},
		{"spaces", "  ", " 0 ", ""},
		{"garbage", "fast", "1.5", "-3"},
		{"over max", "1000001", "1000001", "100000001"},
		{"hex", "0x10", "1e3", "+5"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			setVMRateEnv(t, tc.net, tc.mbps, tc.iops)
			lim := vmRateLimitsFromEnv()
			if lim != (vmRateLimits{}) || lim.enabled() {
				t.Fatalf("limits = %+v, want all off", lim)
			}
			if got, want := chNetSpec(rlTap, rlMac, lim), "tap="+rlTap+",mac="+rlMac; got != want {
				t.Errorf("--net = %q, want today's %q", got, want)
			}
			in := []string{rlRoot, rlVol}
			got := withDiskRateLimits(in, lim)
			if len(got) != 2 || got[0] != rlRoot || got[1] != rlVol {
				t.Errorf("--disk = %q, want today's %q", got, in)
			}
			if o := lim.diskOpts(); o != "" {
				t.Errorf("diskOpts = %q, want empty (volume hot-plug spec unchanged)", o)
			}
		})
	}
}

// On: the exact CH v52 option strings. bw_size is BYTES per bw_refill_time ms,
// ops_size is OPERATIONS per ops_refill_time ms; every bucket refills over 1 s.
func TestVMRateLimitsOnProduceExactCHOptions(t *testing.T) {
	setVMRateEnv(t, "800", "200", "3000")
	lim := vmRateLimitsFromEnv()
	if want := (vmRateLimits{NetMbps: 800, DiskMBps: 200, DiskIOPS: 3000}); lim != want {
		t.Fatalf("limits = %+v, want %+v", lim, want)
	}
	// 800 Mb/s = 800,000,000 bit/s = 100,000,000 bytes/s.
	if got, want := chNetSpec(rlTap, rlMac, lim), "tap="+rlTap+",mac="+rlMac+",bw_size=100000000,bw_refill_time=1000"; got != want {
		t.Errorf("--net = %q\n          want %q", got, want)
	}
	// 200 MB/s = 200,000,000 bytes/s; 3000 IOPS = 3000 ops per 1000 ms.
	const opts = ",bw_size=200000000,bw_refill_time=1000,ops_size=3000,ops_refill_time=1000"
	got := withDiskRateLimits([]string{rlRoot, rlVol}, lim)
	if len(got) != 2 || got[0] != rlRoot+opts || got[1] != rlVol+opts {
		t.Errorf("--disk = %q\n  want each spec + %q", got, opts)
	}
	// The tap stays the first option: recovery.ParseCHArgvTapIP and
	// forceKillWedgedCHFromDisk read it up to the first comma.
	if !strings.HasPrefix(chNetSpec(rlTap, rlMac, lim), "tap="+rlTap+",") {
		t.Error("tap= must stay first in the --net spec")
	}
}

func TestVMRateLimitsUnitConversion(t *testing.T) {
	for _, tc := range []struct {
		lim                vmRateLimits
		netBytes, diskByte uint64
	}{
		{vmRateLimits{NetMbps: 1, DiskMBps: 1}, 125_000, 1_000_000},
		{vmRateLimits{NetMbps: 8, DiskMBps: 7}, 1_000_000, 7_000_000},
		{vmRateLimits{NetMbps: 100, DiskMBps: 50}, 12_500_000, 50_000_000},
		{vmRateLimits{NetMbps: 1000, DiskMBps: 500}, 125_000_000, 500_000_000},
		{vmRateLimits{NetMbps: vmRateMaxNetMbps, DiskMBps: vmRateMaxDiskMBps}, 125_000_000_000, 1_000_000_000_000},
	} {
		if got := tc.lim.netBytesPerSec(); got != tc.netBytes {
			t.Errorf("%d Mb/s = %d bytes/s, want %d", tc.lim.NetMbps, got, tc.netBytes)
		}
		if got := tc.lim.diskBytesPerSec(); got != tc.diskByte {
			t.Errorf("%d MB/s = %d bytes/s, want %d", tc.lim.DiskMBps, got, tc.diskByte)
		}
	}
}

// Each flag is independent: one set adds only its own bucket.
func TestVMRateLimitsEachFlagAlone(t *testing.T) {
	for _, tc := range []struct{ net, mbps, iops, netOpts, diskOpts string }{
		{"100", "", "", ",bw_size=12500000,bw_refill_time=1000", ""},
		{"", "50", "", "", ",bw_size=50000000,bw_refill_time=1000"},
		{"", "", "500", "", ",ops_size=500,ops_refill_time=1000"},
		{" 250 ", "", "", ",bw_size=31250000,bw_refill_time=1000", ""},
	} {
		setVMRateEnv(t, tc.net, tc.mbps, tc.iops)
		lim := vmRateLimitsFromEnv()
		if got := lim.netOpts(); got != tc.netOpts {
			t.Errorf("net=%q mbps=%q iops=%q: netOpts %q, want %q", tc.net, tc.mbps, tc.iops, got, tc.netOpts)
		}
		if got := lim.diskOpts(); got != tc.diskOpts {
			t.Errorf("net=%q mbps=%q iops=%q: diskOpts %q, want %q", tc.net, tc.mbps, tc.iops, got, tc.diskOpts)
		}
	}
}

// Every spec the options are appended to must still parse as one CH option
// list: no empty element, no doubled comma, one value per key.
func TestVMRateLimitsSpecsStayWellFormed(t *testing.T) {
	setVMRateEnv(t, "1000", "100", "2000")
	lim := vmRateLimitsFromEnv()
	kv := regexp.MustCompile(`^[a-z_]+=[^,=]+$`)
	for _, spec := range append(withDiskRateLimits([]string{rlRoot, rlVol}, lim), chNetSpec(rlTap, rlMac, lim)) {
		seen := map[string]bool{}
		for _, opt := range strings.Split(spec, ",") {
			if !kv.MatchString(opt) {
				t.Errorf("%q: malformed option %q", spec, opt)
			}
			k := strings.SplitN(opt, "=", 2)[0]
			if seen[k] {
				t.Errorf("%q: %s given twice", spec, k)
			}
			seen[k] = true
		}
	}
}

// A CH v52 config.json as `ch-remote snapshot` writes it (trimmed to the
// devices that matter): root disk, a volume, scratch, the module disk, one
// NIC, the vsock. CH serialises an absent limiter as null.
const rlSnapConfig = `{
 "cpus":{"boot_vcpus":2,"max_vcpus":2},
 "memory":{"size":2147483648,"mergeable":false,"shared":true},
 "disks":[
  {"path":"/var/platinum/data/vms/src/rootfs.ext4","readonly":false,"direct":false,"num_queues":2,"queue_size":256,"vhost_user":false,"vhost_socket":null,"rate_limit_group":null,"rate_limiter_config":null,"id":"_disk0","serial":null},
  {"path":"/var/platinum/data/vms/src/vol/v1","readonly":false,"direct":true,"num_queues":2,"queue_size":256,"vhost_user":false,"vhost_socket":null,"rate_limit_group":null,"rate_limiter_config":null,"id":"vol-v1","serial":"pt-vol-v1"},
  {"path":"/var/platinum/data/scratch/src.img","readonly":false,"direct":false,"num_queues":2,"queue_size":256,"vhost_user":false,"vhost_socket":null,"rate_limit_group":null,"rate_limiter_config":null,"id":"scratch","serial":"pt-scratch"},
  {"path":"/var/platinum/data/templates/_kernel/kmod-x.sqfs","readonly":true,"direct":false,"num_queues":1,"queue_size":128,"vhost_user":false,"vhost_socket":null,"rate_limit_group":null,"rate_limiter_config":null,"id":"_disk3","serial":"pt-kmod"}
 ],
 "net":[{"tap":"pt-tap-1","ip":null,"mask":null,"mac":"02:42:00:00:00:01","host_mac":"aa:bb:cc:dd:ee:ff","mtu":null,"num_queues":2,"queue_size":256,"vhost_user":false,"vhost_socket":null,"vhost_mode":"Client","id":"_net1","fds":null,"rate_limiter_config":null,"offload_tso":true,"offload_ufo":true,"offload_csum":true}],
 "vsock":{"cid":1234,"socket":"/var/platinum/data/vms/src/vsock.sock","id":"_vsock0"},
 "serial":{"file":null,"mode":"Null","iommu":false,"socket":null},
 "console":{"file":null,"mode":"Off","iommu":false,"socket":null}
}`

func decodeRL(t *testing.T, b []byte) map[string]any {
	t.Helper()
	var c map[string]any
	if err := json.Unmarshal(b, &c); err != nil {
		t.Fatalf("decode: %v\n%s", err, b)
	}
	return c
}

func rlOf(t *testing.T, dev any) string {
	t.Helper()
	b, err := json.Marshal(dev.(map[string]any)["rate_limiter_config"])
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func reencode(t *testing.T, c map[string]any) string {
	t.Helper()
	b, err := json.Marshal(c)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// Restore, flags on: the NIC and every guest disk carry this host's limits in
// exactly the JSON CH's RateLimiterConfig (deny_unknown_fields) accepts; the
// module disk and the vsock are untouched.
func TestSnapConfigGetsThisHostsRateLimits(t *testing.T) {
	lim := vmRateLimits{NetMbps: 800, DiskMBps: 200, DiskIOPS: 3000}
	c := decodeRL(t, []byte(rlSnapConfig))
	vsockBefore := reencode(t, map[string]any{"v": c["vsock"]})
	if !applyVMRateLimitsToSnapConfig(c, lim) {
		t.Fatal("reported nothing applied")
	}
	const wantNet = `{"bandwidth":{"one_time_burst":0,"refill_time":1000,"size":100000000},"ops":null}`
	const wantDisk = `{"bandwidth":{"one_time_burst":0,"refill_time":1000,"size":200000000},"ops":{"one_time_burst":0,"refill_time":1000,"size":3000}}`
	if got := rlOf(t, c["net"].([]any)[0]); got != wantNet {
		t.Errorf("net rate_limiter_config = %s\n                     want %s", got, wantNet)
	}
	disks := c["disks"].([]any)
	for i := 0; i < 3; i++ {
		if got := rlOf(t, disks[i]); got != wantDisk {
			t.Errorf("disk %d rate_limiter_config = %s\n                         want %s", i, got, wantDisk)
		}
	}
	if got := rlOf(t, disks[3]); got != "null" {
		t.Errorf("module disk (pt-kmod) got a limiter: %s", got)
	}
	if got := reencode(t, map[string]any{"v": c["vsock"]}); got != vsockBefore {
		t.Errorf("vsock changed: %s -> %s", vsockBefore, got)
	}
	// Disk bandwidth only: ops stays null, and vice versa.
	c = decodeRL(t, []byte(rlSnapConfig))
	applyVMRateLimitsToSnapConfig(c, vmRateLimits{DiskIOPS: 500})
	if got, want := rlOf(t, c["disks"].([]any)[0]), `{"bandwidth":null,"ops":{"one_time_burst":0,"refill_time":1000,"size":500}}`; got != want {
		t.Errorf("IOPS-only disk limiter = %s, want %s", got, want)
	}
	if got := rlOf(t, c["net"].([]any)[0]); got != "null" {
		t.Errorf("IOPS-only must not limit the NIC: %s", got)
	}
}

// Restore, flags off, snapshot taken WITHOUT limits (every snapshot that
// exists today): nothing changes — not even a key added.
func TestSnapConfigWithoutLimitsIsUntouchedWhenOff(t *testing.T) {
	for _, body := range []string{
		rlSnapConfig,
		// Older/trimmed configs with no rate_limiter_config key at all.
		strings.ReplaceAll(rlSnapConfig, `"rate_limiter_config":null,`, ``),
	} {
		c := decodeRL(t, []byte(body))
		before := reencode(t, c)
		if applyVMRateLimitsToSnapConfig(c, vmRateLimits{}) {
			t.Error("off reported a change on a config with no limiter")
		}
		if after := reencode(t, c); after != before {
			t.Errorf("off changed a config with no limiter:\n%s\n->\n%s", before, after)
		}
	}
}

// Restore, flags off, snapshot taken WITH limits: they are lifted, so unsetting
// the flags is a working kill switch for boxes stopped while limited.
func TestSnapConfigLimitsAreLiftedWhenOff(t *testing.T) {
	c := decodeRL(t, []byte(rlSnapConfig))
	applyVMRateLimitsToSnapConfig(c, vmRateLimits{NetMbps: 100, DiskMBps: 10, DiskIOPS: 100})
	c = decodeRL(t, []byte(reencode(t, c))) // round-trip, as a stop-snap would
	if !applyVMRateLimitsToSnapConfig(c, vmRateLimits{}) {
		t.Fatal("off did not report lifting the limits")
	}
	if got := rlOf(t, c["net"].([]any)[0]); got != "null" {
		t.Errorf("net limiter not lifted: %s", got)
	}
	for i, d := range c["disks"].([]any) {
		if got := rlOf(t, d); got != "null" {
			t.Errorf("disk %d limiter not lifted: %s", i, got)
		}
	}
}

// Devices CH refuses a limiter on are left alone.
func TestSnapConfigSkipsDevicesCHCannotLimit(t *testing.T) {
	c := decodeRL(t, []byte(rlSnapConfig))
	disks := c["disks"].([]any)
	disks[1].(map[string]any)["vhost_user"] = true
	disks[2].(map[string]any)["rate_limit_group"] = "grp0"
	c["net"].([]any)[0].(map[string]any)["vhost_user"] = true
	applyVMRateLimitsToSnapConfig(c, vmRateLimits{NetMbps: 100, DiskMBps: 10})
	if got := rlOf(t, disks[1]); got != "null" {
		t.Errorf("vhost-user disk got a limiter: %s", got)
	}
	if got := rlOf(t, disks[2]); got != "null" {
		t.Errorf("rate_limit_group disk got a limiter: %s", got)
	}
	if got := rlOf(t, c["net"].([]any)[0]); got != "null" {
		t.Errorf("vhost-user NIC got a limiter: %s", got)
	}
	if got := rlOf(t, disks[0]); got == "null" {
		t.Error("the root disk lost its limiter")
	}
}

// The real restore rewrites read the flags: a stop-snap resume
// (rewriteSnapConfigForRestore) and a clone/template restore
// (patchSnapshotConfig), both ways round.
func TestRestoreRewritesApplyTheHostFlags(t *testing.T) {
	dir := t.TempDir()
	cfg := filepath.Join(dir, "config.json")

	// Taken WITHOUT limits, restored on a limited host.
	setVMRateEnv(t, "400", "", "")
	if err := os.WriteFile(cfg, []byte(rlSnapConfig), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := rewriteSnapConfigForRestore(cfg, vmRateLimitsFromEnv()); err != nil {
		t.Fatal(err)
	}
	b, _ := os.ReadFile(cfg)
	c := decodeRL(t, b)
	if got, want := rlOf(t, c["net"].([]any)[0]), `{"bandwidth":{"one_time_burst":0,"refill_time":1000,"size":50000000},"ops":null}`; got != want {
		t.Errorf("stop-snap resume net limiter = %s, want %s", got, want)
	}
	if got := rlOf(t, c["disks"].([]any)[0]); got != "null" {
		t.Errorf("disk flags are off; disk got %s", got)
	}

	// Taken WITH limits (the file just written), restored on an unlimited host.
	setVMRateEnv(t, "", "", "")
	if err := rewriteSnapConfigForRestore(cfg, vmRateLimitsFromEnv()); err != nil {
		t.Fatal(err)
	}
	b, _ = os.ReadFile(cfg)
	if got := rlOf(t, decodeRL(t, b)["net"].([]any)[0]); got != "null" {
		t.Errorf("unlimited host kept the snapshot's limiter: %s", got)
	}

	// Warm-pool clone of a template: the template's own limiter (if any) is
	// replaced by this host's, alongside the tap/mac/disk/vsock rewrite.
	setVMRateEnv(t, "", "100", "1000")
	out, err := patchSnapshotConfig([]byte(rlSnapConfig), "02:42:00:00:00:01", "02:42:00:00:09:09", "pt-tap-9", "/x/clone.ext4", "/x/vsock.sock", vmRateLimitsFromEnv())
	if err != nil {
		t.Fatal(err)
	}
	c = decodeRL(t, out)
	if got, want := rlOf(t, c["disks"].([]any)[0]), `{"bandwidth":{"one_time_burst":0,"refill_time":1000,"size":100000000},"ops":{"one_time_burst":0,"refill_time":1000,"size":1000}}`; got != want {
		t.Errorf("clone root disk limiter = %s, want %s", got, want)
	}
	if got := rlOf(t, c["net"].([]any)[0]); got != "null" {
		t.Errorf("net flag is off; clone NIC got %s", got)
	}
	if got := c["net"].([]any)[0].(map[string]any)["tap"]; got != "pt-tap-9" {
		t.Errorf("tap rewrite lost: %v", got)
	}
	if got := c["disks"].([]any)[0].(map[string]any)["path"]; got != "/x/clone.ext4" {
		t.Errorf("disk path rewrite lost: %v", got)
	}

	// Flags off: a clone of a limiter-free template is what it was before.
	setVMRateEnv(t, "", "", "")
	out, err = patchSnapshotConfig([]byte(rlSnapConfig), "02:42:00:00:00:01", "02:42:00:00:09:09", "pt-tap-9", "/x/clone.ext4", "/x/vsock.sock", vmRateLimitsFromEnv())
	if err != nil {
		t.Fatal(err)
	}
	for i, d := range decodeRL(t, out)["disks"].([]any) {
		if got := rlOf(t, d); got != "null" {
			t.Errorf("off: clone disk %d got %s", i, got)
		}
	}
}

// startVMAt is the one place a fresh CH boot's argv is built: create, cold
// start, disk-only resume, disk-only snapshot restore/fork, resize boot,
// restore-from-backup and template boot tests all call it. Fence that the
// limits are wired into it — guest disks before the module disk is appended,
// the NIC via chNetSpec, the vsock untouched — and that no other file builds a
// --net or --disk argv that would skip them.
func TestEveryFreshBootArgvCarriesTheRateLimits(t *testing.T) {
	body := funcBody(t, srcOf(t, "main.go"), "func startVMAt(")
	read := strings.Index(body, "rateLimits := vmRateLimitsFor(sandboxID)")
	disks := strings.Index(body, "diskArgs = withDiskRateLimits(diskArgs, rateLimits)")
	scratch := strings.Index(body, "scratchDiskSpec(sandboxID, blkQueues)")
	kmod := strings.Index(body, "guestKmodDiskSpec()")
	diskFlag := strings.Index(body, `args = append(args, "--disk")`)
	if read < 0 || disks < 0 || scratch < 0 || kmod < 0 || diskFlag < 0 {
		t.Fatalf("startVMAt disk assembly moved (read=%d limit=%d scratch=%d kmod=%d --disk=%d): update this fence",
			read, disks, scratch, kmod, diskFlag)
	}
	if !(read < disks && scratch < disks && disks < kmod && kmod < diskFlag) {
		t.Errorf("disk limits must apply after every guest disk is collected and before the module disk / --disk flag "+
			"(read=%d limit=%d scratch=%d kmod=%d --disk=%d)", read, disks, scratch, kmod, diskFlag)
	}
	if !strings.Contains(body, `"--net", chNetSpec(tapName, mac, rateLimits),`) {
		t.Error("startVMAt's --net no longer goes through chNetSpec")
	}
	if !strings.Contains(body, `"--vsock", fmt.Sprintf("cid=%d,socket=%s", vsockCid, vsockSock)`) {
		t.Error("the vsock spec changed; it must stay unlimited (control channel)")
	}

	// No other non-test source may build a CH --net / --disk argv.
	files, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range files {
		if strings.HasSuffix(f, "_test.go") {
			continue
		}
		src := srcOf(t, f)
		for _, flag := range []string{`"--net"`, `"--disk"`} {
			n := strings.Count(src, flag)
			if f == "main.go" {
				n -= strings.Count(body, flag)
			}
			if flag == `"--disk"` {
				// ch-remote resize-disk --disk <id> names a device; it builds no spec.
				n -= strings.Count(src, `"--disk", diskID, "--size"`)
				// The GPU scrub VM runs no tenant code; its one disk is our own image, read-only.
				n -= strings.Count(src, `"--disk", "path=" + gpuScrubImage() + ",readonly=on,`)
			}
			if n > 0 {
				t.Errorf("%s builds a CH %s argv outside startVMAt: route it through chNetSpec/withDiskRateLimits", f, flag)
			}
		}
	}
	// Hot-plugged volume disks get the same per-disk opts as a cold boot.
	if !strings.Contains(funcBody(t, srcOf(t, "vol_attach.go"), "func volAddDisk("), "vmRateLimitsFor(sandboxID)") ||
		!strings.Contains(funcBody(t, srcOf(t, "vol_attach.go"), "func volDiskConfig("), "diskRateLimiterJSON()") {
		t.Error("volAddDisk hot-plugs a volume without the disk rate limit")
	}
}

// Burst unset, 0, 1 or unusable: the disk buckets are today's one-second ones,
// byte for byte, on the CH argv and in a restore's config.
func TestDiskBurstOffKeepsOneSecondBuckets(t *testing.T) {
	const want = ",bw_size=200000000,bw_refill_time=1000,ops_size=10000,ops_refill_time=1000"
	for _, b := range []string{"", "0", "1", " 1 ", "fast", "-5", "2.5", "3601"} {
		setVMRateEnv(t, "500", "200", "10000")
		t.Setenv(envVMDiskBurstS, b)
		lim := vmRateLimitsFromEnv()
		if lim != (vmRateLimits{NetMbps: 500, DiskMBps: 200, DiskIOPS: 10000}) {
			t.Errorf("burst=%q: limits %+v", b, lim)
		}
		if got := lim.diskOpts(); got != want {
			t.Errorf("burst=%q: diskOpts %q, want %q", b, got, want)
		}
		c := decodeRL(t, []byte(rlSnapConfig))
		applyVMRateLimitsToSnapConfig(c, lim)
		if got, w := rlOf(t, c["disks"].([]any)[0]), `{"bandwidth":{"one_time_burst":0,"refill_time":1000,"size":200000000},"ops":{"one_time_burst":0,"refill_time":1000,"size":10000}}`; got != w {
			t.Errorf("burst=%q: restore limiter %s, want %s", b, got, w)
		}
	}
}

// Burst N: each disk bucket holds N seconds of its rate and refills over N
// seconds, so the refill rate, the sustained cap, is exactly the flag's. The
// NIC bucket is not touched.
func TestDiskBurstDeepensOnlyTheDiskBuckets(t *testing.T) {
	setVMRateEnv(t, "500", "200", "10000")
	t.Setenv(envVMDiskBurstS, "30")
	lim := vmRateLimitsFromEnv()
	if lim.DiskBurstS != 30 {
		t.Fatalf("DiskBurstS = %d, want 30", lim.DiskBurstS)
	}
	const want = ",bw_size=6000000000,bw_refill_time=30000,ops_size=300000,ops_refill_time=30000"
	if got := lim.diskOpts(); got != want {
		t.Errorf("diskOpts %q\n   want %q", got, want)
	}
	if got := withDiskRateLimits([]string{rlRoot}, lim); got[0] != rlRoot+want {
		t.Errorf("--disk %q", got[0])
	}
	if got, w := chNetSpec(rlTap, rlMac, lim), "tap="+rlTap+",mac="+rlMac+",bw_size=62500000,bw_refill_time=1000"; got != w {
		t.Errorf("--net %q, want %q (burst is disk only)", got, w)
	}
	// Sustained rate = size / refill_time, unchanged.
	if r := lim.diskBucketBytes() * 1000 / lim.diskRefillMs(); r != 200_000_000 {
		t.Errorf("sustained bandwidth %d B/s, want 200000000", r)
	}
	if r := lim.diskBucketOps() * 1000 / lim.diskRefillMs(); r != 10_000 {
		t.Errorf("sustained ops %d/s, want 10000", r)
	}
	c := decodeRL(t, []byte(rlSnapConfig))
	applyVMRateLimitsToSnapConfig(c, lim)
	const wantDisk = `{"bandwidth":{"one_time_burst":0,"refill_time":30000,"size":6000000000},"ops":{"one_time_burst":0,"refill_time":30000,"size":300000}}`
	for i := 0; i < 3; i++ {
		if got := rlOf(t, c["disks"].([]any)[i]); got != wantDisk {
			t.Errorf("restore disk %d limiter %s\n                  want %s", i, got, wantDisk)
		}
	}
	if got := rlOf(t, c["net"].([]any)[0]); got != `{"bandwidth":{"one_time_burst":0,"refill_time":1000,"size":62500000},"ops":null}` {
		t.Errorf("restore NIC limiter %s", got)
	}
	// What sizes itself to the disk rate keeps the sustained one.
	base := lim
	base.DiskBurstS = 0
	if guestWritebackFor(lim) != guestWritebackFor(base) {
		t.Error("burst changed the guest writeback limits")
	}
	if guestGuardInstall(lim) != guestGuardInstall(base) {
		t.Error("burst changed pt-guard's disk rate")
	}
	// Hot-plugged volumes get the same buckets.
	if got := rlOf(t, volDiskConfig(vold.Device{NodePath: "/dev/x", CHID: "v", Serial: "s"}, 2, lim)); got != wantDisk {
		t.Errorf("hot-plug limiter %s", got)
	}
}

// A burst with no disk rate deepens nothing; the largest allowed burst over
// the largest rate still fits CH's u64 byte count.
func TestDiskBurstNeedsARateAndCannotOverflow(t *testing.T) {
	setVMRateEnv(t, "500", "", "")
	t.Setenv(envVMDiskBurstS, "30")
	lim := vmRateLimitsFromEnv()
	if lim.DiskBurstS != 0 || lim.diskOpts() != "" {
		t.Errorf("burst without a disk rate: %+v %q", lim, lim.diskOpts())
	}
	setVMRateEnv(t, "", "1000000", "100000000")
	t.Setenv(envVMDiskBurstS, "3600")
	lim = vmRateLimitsFromEnv()
	if lim.diskBucketBytes() != 3_600_000_000_000_000 || lim.diskBucketOps() != 360_000_000_000 {
		t.Errorf("max buckets %d bytes %d ops", lim.diskBucketBytes(), lim.diskBucketOps())
	}
}
