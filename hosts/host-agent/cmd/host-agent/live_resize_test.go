package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// ── boot config ───────────────────────────────────────────────────────────

func TestCHFlagsAreTheHistoricalOnesWithoutHeadroom(t *testing.T) {
	// Byte-for-byte what every boot got before live resize existed: a host
	// with the flag off must boot exactly as it always has.
	if got := chCPUsArg(4, nil); got != "boot=4,max_phys_bits=39" {
		t.Fatalf("cpus = %q", got)
	}
	if got := chMemoryArg(8192, nil); got != "size=8192M,thp=on,shared=on" {
		t.Fatalf("memory = %q", got)
	}
	if got := liveResizeCmdline(nil); got != "" {
		t.Fatalf("cmdline = %q", got)
	}
	// Headroom on only one axis changes only that flag.
	cpuOnly := &liveResizeBoot{MaxCPU: 8}
	if chMemoryArg(2048, cpuOnly) != "size=2048M,thp=on,shared=on" || liveResizeCmdline(cpuOnly) != "" {
		t.Fatal("CPU-only headroom touched the memory flags")
	}
	if chCPUsArg(8, cpuOnly) != "boot=8,max_phys_bits=39" {
		t.Fatal("max equal to boot must not be passed")
	}
}

func TestCHFlagsWithHeadroom(t *testing.T) {
	lr := &liveResizeBoot{MaxCPU: 16, BootRamMb: 2048, HotplugMb: 14336}
	if got := chCPUsArg(2, lr); got != "boot=2,max=16,max_phys_bits=39" {
		t.Fatalf("cpus = %q", got)
	}
	if got := chMemoryArg(2048, lr); got != "size=2048M,thp=on,shared=on,hotplug_method=virtio-mem,hotplug_size=14336M" {
		t.Fatalf("memory = %q", got)
	}
	want := " memhp_default_state=online_movable init_on_alloc=0"
	if got := liveResizeCmdline(lr); got != want {
		t.Fatalf("cmdline = %q", got)
	}
}

// A box above its floor boots at the floor and plugs the rest at boot: the
// guest has the size it asked for, and can go down to the floor live.
func TestCHFlagsBootAtTheFloorAndPlugTheRest(t *testing.T) {
	lr := &liveResizeBoot{MaxCPU: 32, BootRamMb: 16384, HotplugMb: 114688, PluggedMb: 49152}
	if got := chMemoryArg(65536, lr); got != "size=16384M,thp=on,shared=on,hotplug_method=virtio-mem,hotplug_size=114688M,hotplugged_size=49152M" {
		t.Fatalf("memory = %q", got)
	}
}

func TestPlanLiveResizeBoot(t *testing.T) {
	type c struct {
		mode              string
		optOut, rootVol   bool
		gpus, cpu, ramMb  int
		hostCPUs          int
		capCPU, capRamMb  int
		plug              bool
		ok                bool
		maxCPU, hotplugMb int
		bootMb, pluggedMb int
	}
	for name, tc := range map[string]c{
		"off":                               {mode: "off", cpu: 2, ramMb: 2048, hostCPUs: 32, capCPU: 16, capRamMb: 32768},
		"all":                               {mode: "all", cpu: 2, ramMb: 2048, hostCPUs: 32, capCPU: 16, capRamMb: 32768, ok: true, maxCPU: 16, hotplugMb: 14336, bootMb: 2048},
		"boot is at least an eighth of max": {mode: "all", cpu: 1, ramMb: 1024, hostCPUs: 32, capCPU: 16, capRamMb: 32768, ok: true, maxCPU: 16, hotplugMb: 7168, bootMb: 1024},
		"capped by the host's own cores":    {mode: "all", cpu: 2, ramMb: 4096, hostCPUs: 6, capCPU: 16, capRamMb: 32768, ok: true, maxCPU: 6, hotplugMb: 28672, bootMb: 4096},
		"region is 128 MiB aligned":         {mode: "all", cpu: 2, ramMb: 1000, hostCPUs: 32, capCPU: 2, capRamMb: 1300, ok: true, maxCPU: 2, hotplugMb: 256, bootMb: 1000},
		"no headroom at all":                {mode: "all", cpu: 16, ramMb: 32768, hostCPUs: 32, capCPU: 16, capRamMb: 32768},
		"cpu only":                          {mode: "all", cpu: 2, ramMb: 32768, hostCPUs: 32, capCPU: 16, capRamMb: 32768, ok: true, maxCPU: 16, bootMb: 32768},
		"opted out (warm builder)":          {mode: "all", optOut: true, cpu: 2, ramMb: 2048, hostCPUs: 32, capCPU: 16, capRamMb: 32768},
		"gpu boxes never":                   {mode: "all", gpus: 1, cpu: 2, ramMb: 2048, hostCPUs: 32, capCPU: 16, capRamMb: 32768},
		"root mode skips a disk box":        {mode: "root", cpu: 2, ramMb: 2048, hostCPUs: 32, capCPU: 16, capRamMb: 32768},
		"root mode takes a root-volume box": {mode: "root", rootVol: true, cpu: 2, ramMb: 2048, hostCPUs: 32, capCPU: 16, capRamMb: 32768, ok: true, maxCPU: 16, hotplugMb: 14336, bootMb: 2048},
		"booting above the cap keeps boot":  {mode: "all", cpu: 20, ramMb: 2048, hostCPUs: 32, capCPU: 16, capRamMb: 32768, ok: true, maxCPU: 20, hotplugMb: 14336, bootMb: 2048},
		// With the guest certain to plug at boot: a floor at a quarter.
		"64 GB box: 16..128 GB":                    {mode: "root", rootVol: true, cpu: 16, ramMb: 65536, hostCPUs: 240, capCPU: 32, capRamMb: 131072, plug: true, ok: true, maxCPU: 32, hotplugMb: 114688, bootMb: 16384, pluggedMb: 49152},
		"16 GB box: 4..32 GB":                      {mode: "all", cpu: 4, ramMb: 16384, hostCPUs: 240, capCPU: 32, capRamMb: 131072, plug: true, ok: true, maxCPU: 32, hotplugMb: 28672, bootMb: 4096, pluggedMb: 12288},
		"4 GB box: floor 2 GB":                     {mode: "all", cpu: 2, ramMb: 4096, hostCPUs: 240, capCPU: 32, capRamMb: 131072, plug: true, ok: true, maxCPU: 32, hotplugMb: 14336, bootMb: 2048, pluggedMb: 2048},
		"2 GB box: no floor":                       {mode: "all", cpu: 2, ramMb: 2048, hostCPUs: 240, capCPU: 32, capRamMb: 131072, plug: true, ok: true, maxCPU: 32, hotplugMb: 14336, bootMb: 2048},
		"odd size plugs whole blocks":              {mode: "all", cpu: 2, ramMb: 10000, hostCPUs: 240, capCPU: 32, capRamMb: 131072, plug: true, ok: true, maxCPU: 32, hotplugMb: 17920, bootMb: 2576, pluggedMb: 7424},
		"ceiling under the request keeps no floor": {mode: "all", cpu: 2, ramMb: 65536, hostCPUs: 240, capCPU: 32, capRamMb: 49152, plug: true, ok: true, maxCPU: 32, bootMb: 65536},
		"ceiling caps the region over a floor":     {mode: "all", cpu: 2, ramMb: 65536, hostCPUs: 240, capCPU: 32, capRamMb: 98304, plug: true, ok: true, maxCPU: 32, hotplugMb: 81920, bootMb: 16384, pluggedMb: 49152},
	} {
		b, ok := planLiveResizeBoot(tc.mode, tc.optOut, tc.rootVol, tc.gpus, tc.cpu, tc.ramMb, tc.hostCPUs, tc.capCPU, tc.capRamMb, tc.plug)
		if ok != tc.ok || (ok && (b.MaxCPU != tc.maxCPU || b.HotplugMb != tc.hotplugMb || b.BootRamMb != tc.bootMb || b.PluggedMb != tc.pluggedMb)) {
			t.Errorf("%s: got %+v ok=%v, want max=%d hotplug=%d boot=%d plugged=%d ok=%v", name, b, ok, tc.maxCPU, tc.hotplugMb, tc.bootMb, tc.pluggedMb, tc.ok)
		}
		if !ok {
			continue
		}
		if b.maxRamMb() > b.BootRamMb*liveResizeMaxRamRatio {
			t.Errorf("%s: max %d is more than %dx the boot size %d", name, b.maxRamMb(), liveResizeMaxRamRatio, b.BootRamMb)
		}
		if b.BootRamMb+b.PluggedMb != tc.ramMb {
			t.Errorf("%s: boots at %d + plugs %d, not the %d asked for", name, b.BootRamMb, b.PluggedMb, tc.ramMb)
		}
		if b.HotplugMb%virtioMemAlignMb != 0 || b.PluggedMb%virtioMemAlignMb != 0 || b.PluggedMb > b.HotplugMb {
			t.Errorf("%s: region %d / plugged %d not whole 128 MiB blocks inside the region", name, b.HotplugMb, b.PluggedMb)
		}
	}
}

func TestShrinkSettleGrowsWithWhatIsRemoved(t *testing.T) {
	if got := liveResizeShrinkSettle(4096, 8192); got != liveResizeSettle {
		t.Fatalf("a grow waits %s", got)
	}
	if got := liveResizeShrinkSettle(65536, 16384); got != liveResizeSettle+48*time.Second {
		t.Fatalf("a 48 GiB shrink waits %s", got)
	}
	if got := liveResizeShrinkSettle(1<<20, 2048); got != liveResizeSettleMax {
		t.Fatalf("a huge shrink waits %s, past the cap", got)
	}
}

func TestLiveRangeOfABootAndOfAnAdoptedVM(t *testing.T) {
	r := liveResizeRangeOfBoot(16, 65536, &liveResizeBoot{MaxCPU: 32, BootRamMb: 16384, HotplugMb: 114688, PluggedMb: 49152})
	if *r != (liveResizeRange{MaxCPU: 32, MinRamMb: 16384, MaxRamMb: 131072, PlugMb: 49152}) {
		t.Fatalf("boot range %+v", *r)
	}
	if r := liveResizeRangeOfBoot(4, 8192, nil); *r != (liveResizeRange{MaxCPU: 4, MinRamMb: 8192, MaxRamMb: 8192}) {
		t.Fatalf("no-headroom range %+v", *r)
	}
	c, err := parseCHCompute([]byte(chInfoJSON("Running", 16, 32, 16384, 114688, 49152, 65536)))
	if err != nil {
		t.Fatal(err)
	}
	if r := liveResizeRangeOf(c); *r != (liveResizeRange{MaxCPU: 32, MinRamMb: 16384, MaxRamMb: 131072}) {
		t.Fatalf("adopted range %+v", *r)
	}
}

func TestLiveResizeModeAndOptOuts(t *testing.T) {
	for v, want := range map[string]string{"": "off", "0": "off", "1": "all", "all": "all", "ROOT": "root", "yes please": "off"} {
		t.Setenv("PT_LIVE_RESIZE", v)
		if got := liveResizeMode(); got != want {
			t.Errorf("PT_LIVE_RESIZE=%q -> %q, want %q", v, got, want)
		}
	}
	t.Setenv("PT_LIVE_RESIZE", "1")
	if liveResizeBootFor("sbx_lr_a", 0, 1, 1024, false) == nil {
		t.Fatal("an ordinary sandbox got no headroom with the flag on")
	}
	if liveResizeBootFor("boottest-abcd1", 0, 1, 1024, false) != nil {
		t.Fatal("a template boot test got headroom")
	}
	noteLiveResizeOptOut("sbx_lr_a", true)
	if liveResizeBootFor("sbx_lr_a", 0, 1, 1024, false) != nil {
		t.Fatal("an opted-out builder got headroom")
	}
	noteLiveResizeOptOut("sbx_lr_a", false)
	if liveResizeBootFor("sbx_lr_a", 0, 1, 1024, false) == nil {
		t.Fatal("clearing the opt-out did not take")
	}
}

func TestStartVMBuildsItsFlagsThroughTheLiveResizeBuilders(t *testing.T) {
	b, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	src := string(b)
	for _, want := range []string{
		`"--cpus", chCPUsArg(cpu, liveBoot)`,
		`"--memory", chMemoryArg(ramMb, liveBoot)`,
		`guestKernelCmdline(netCmdline)+liveResizeCmdline(liveBoot)`,
		`liveBoot := liveResizeBootFor(sandboxID, gpus, cpu, ramMb, rootVol)`,
		`case "sandbox.resize_live":`,
		`"liveResizeV":    liveResizeWireVersion`,
	} {
		if !strings.Contains(src, want) {
			t.Errorf("main.go lost %q", want)
		}
	}
	if strings.Contains(src, `fmt.Sprintf("boot=%d,max_phys_bits=39", cpu)`) {
		t.Error("startVMAt formats --cpus itself again; the live-resize builder is bypassed")
	}
}

// ── ch-remote info ────────────────────────────────────────────────────────

// chInfoJSON is the shape `ch-remote info` prints (CH v52 VmInfoResponse),
// trimmed to what the resize reads.
func chInfoJSON(state string, boot, maxV, sizeMb, hotplugMb, hotpluggedMb, actualMb int) string {
	hp, hpd := "null", "null"
	method := "Acpi"
	if hotplugMb > 0 {
		method, hp = "VirtioMem", fmt.Sprint(int64(hotplugMb)<<20)
	}
	if hotpluggedMb > 0 {
		hpd = fmt.Sprint(int64(hotpluggedMb) << 20)
	}
	return fmt.Sprintf(`{"state":%q,"memory_actual_size":%d,"config":{
		"cpus":{"boot_vcpus":%d,"max_vcpus":%d,"max_phys_bits":39},
		"memory":{"size":%d,"hotplug_method":%q,"hotplug_size":%s,"hotplugged_size":%s,"shared":true,"thp":true},
		"net":[{"tap":"pt-tap-123","mac":"02:00:0a:2a:01:05"}],"vsock":{"cid":123,"socket":"/x"}}}`,
		state, int64(actualMb)<<20, boot, maxV, int64(sizeMb)<<20, method, hp, hpd)
}

func TestParseCHCompute(t *testing.T) {
	c, err := parseCHCompute([]byte(chInfoJSON("Running", 2, 16, 2048, 14336, 2048, 4096)))
	if err != nil {
		t.Fatal(err)
	}
	want := chCompute{State: "Running", BootVcpus: 2, MaxVcpus: 16, SizeMb: 2048, HotplugMb: 14336, HotpluggedMb: 2048, ActualMb: 4096, VirtioMem: true}
	if c != want {
		t.Fatalf("got %+v\nwant %+v", c, want)
	}
	if c.requestedRamMb() != 4096 || c.maxRamMb() != 16384 {
		t.Fatalf("requested=%d max=%d", c.requestedRamMb(), c.maxRamMb())
	}
	// A VM booted the historical way: no max_vcpus headroom, no virtio-mem.
	old, err := parseCHCompute([]byte(chInfoJSON("Running", 4, 4, 8192, 0, 0, 8192)))
	if err != nil || old.VirtioMem || old.MaxVcpus != 4 || old.maxRamMb() != 8192 {
		t.Fatalf("historical boot: %+v %v", old, err)
	}
	for _, bad := range []string{`not json`, `{}`, `{"config":{"cpus":{"boot_vcpus":0}}}`} {
		if _, err := parseCHCompute([]byte(bad)); err == nil {
			t.Errorf("parseCHCompute(%s) accepted", bad)
		}
	}
}

func TestPlanLiveResizeRefusesWhatTheBootCannotDo(t *testing.T) {
	grown := chCompute{State: "Running", BootVcpus: 2, MaxVcpus: 16, SizeMb: 2048, HotplugMb: 14336, VirtioMem: true, ActualMb: 2048}
	historical := chCompute{State: "Running", BootVcpus: 2, MaxVcpus: 2, SizeMb: 2048, ActualMb: 2048}
	for name, tc := range map[string]struct {
		c         chCompute
		cpu, ram  int
		refusal   string // "" = accepted
		cpuChange bool
		memChange bool
	}{
		"grow both":                  {c: grown, cpu: 8, ram: 8192, cpuChange: true, memChange: true},
		"cpu only":                   {c: grown, cpu: 4, ram: 2048, cpuChange: true},
		"cpu shrink":                 {c: chCompute{State: "Running", BootVcpus: 8, MaxVcpus: 16, SizeMb: 2048}, cpu: 2, ram: 2048, cpuChange: true},
		"nothing":                    {c: grown, cpu: 2, ram: 2048},
		"cpu over max":               {c: grown, cpu: 17, ram: 2048, refusal: "above this boot's maximum of 16"},
		"ram over max":               {c: grown, cpu: 2, ram: 16386, refusal: "above this boot's maximum of 16384"},
		"ram below boot":             {c: grown, cpu: 2, ram: 1024, refusal: "below the 2048 MB this VM booted with"},
		"odd ram":                    {c: grown, cpu: 2, ram: 2049, refusal: "multiple of 2 MB"},
		"historical boot cpu grow":   {c: historical, cpu: 4, ram: 2048, refusal: "no vCPU headroom"},
		"historical boot ram grow":   {c: historical, cpu: 2, ram: 4096, refusal: "no memory hotplug"},
		"historical boot cpu shrink": {c: chCompute{State: "Running", BootVcpus: 4, MaxVcpus: 4, SizeMb: 2048}, cpu: 2, ram: 2048, cpuChange: true},
		"paused":                     {c: chCompute{State: "Paused", BootVcpus: 2, MaxVcpus: 16, SizeMb: 2048}, cpu: 4, ram: 2048, refusal: "the VM is paused"},
	} {
		p, err := planLiveResize(tc.c, tc.cpu, tc.ram)
		if tc.refusal != "" {
			if err == nil || !strings.HasPrefix(err.Error(), liveResizeUnsupported) || !strings.Contains(err.Error(), tc.refusal) {
				t.Errorf("%s: err = %v, want a refusal containing %q", name, err, tc.refusal)
			}
			continue
		}
		if err != nil || p.CPU != tc.cpuChange || p.Memory != tc.memChange {
			t.Errorf("%s: plan %+v err %v, want cpu=%v mem=%v", name, p, err, tc.cpuChange, tc.memChange)
		}
	}
}

// ── cgroup ────────────────────────────────────────────────────────────────

func TestVMScopeUnitComesFromTheProcessCgroup(t *testing.T) {
	proc := t.TempDir()
	write := func(pid int, body string) {
		d := filepath.Join(proc, fmt.Sprint(pid))
		_ = os.MkdirAll(d, 0o755)
		if err := os.WriteFile(filepath.Join(d, "cgroup"), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write(10, "0::/pt-vms.slice/pt-vm-sbx_abc-1729000000000000000.scope\n")
	write(11, "0::/system.slice/platinum-host-agent.service\n")
	if got := vmScopeUnitForPid(proc, 10); got != "pt-vm-sbx_abc-1729000000000000000.scope" {
		t.Fatalf("unit = %q", got)
	}
	if got := vmScopeUnitForPid(proc, 11); got != "" {
		t.Fatalf("an uncapped VM named unit %q", got)
	}
	if got := vmScopeUnitForPid(proc, 12); got != "" {
		t.Fatalf("a missing pid named unit %q", got)
	}
}

func TestLiveScopePropsMatchTheLaunchScope(t *testing.T) {
	for _, sz := range [][2]int{{1, 512}, {4, 8192}, {16, 32768}} {
		launch := strings.Join(vmScopeArgs("u", sz[0], sz[1]), " ")
		for _, p := range liveScopeProps(sz[0], sz[1], true) {
			if !strings.Contains(launch, "--property="+p) {
				t.Errorf("%v: live property %s is not what the launch sets (%s)", sz, p, launch)
			}
		}
	}
	if got := liveScopeProps(2, 4096, false); len(got) != 2 || strings.Contains(strings.Join(got, " "), "Memory") {
		t.Fatalf("CPU-only props carry memory: %v", got)
	}
}

// ── the op, against a fake ch-remote and a fake guest ─────────────────────

type liveResizeRig struct {
	dir   string
	props [][]string
	guest []*liveGuestCompute // served in order; the last repeats
	gErr  error
}

func (r *liveResizeRig) calls(t *testing.T) []string {
	b, _ := os.ReadFile(filepath.Join(r.dir, "calls"))
	var out []string
	for _, l := range strings.Split(strings.TrimSpace(string(b)), "\n") {
		if l != "" {
			out = append(out, l)
		}
	}
	return out
}

// newLiveResizeRig puts a VM in vms[] whose ch-remote reports `before`, and
// `after` once it has been sent a resize.
func newLiveResizeRig(t *testing.T, id, before, after string) *liveResizeRig {
	t.Helper()
	r := &liveResizeRig{dir: t.TempDir()}
	shim := filepath.Join(r.dir, "bin")
	_ = os.MkdirAll(shim, 0o755)
	script := `#!/bin/sh
d="` + r.dir + `"
shift 2
case "$1" in
  info) cat "$d/info.json" ;;
  resize) echo "$*" >> "$d/calls"; [ -f "$d/after.json" ] && cp "$d/after.json" "$d/info.json" ;;
  *) echo "unexpected $*" >&2; exit 1 ;;
esac
`
	if err := os.WriteFile(filepath.Join(shim, "ch-remote"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(r.dir, "info.json"), []byte(before), 0o644)
	if after != "" {
		_ = os.WriteFile(filepath.Join(r.dir, "after.json"), []byte(after), 0o644)
	}
	t.Setenv("PATH", shim+string(os.PathListSeparator)+os.Getenv("PATH"))

	proc := filepath.Join(r.dir, "proc")
	_ = os.MkdirAll(filepath.Join(proc, "4242"), 0o755)
	_ = os.WriteFile(filepath.Join(proc, "4242", "cgroup"), []byte("0::/pt-vms.slice/pt-vm-"+id+"-1.scope\n"), 0o644)

	oldGuest, oldPid, oldProc, oldSet, oldPoll, oldSettle := liveResizeGuest, liveResizeCHPid, liveResizeProcRoot, liveResizeSetProps, liveResizePoll, liveResizeSettle
	n := 0
	liveResizeGuest = func(string) (*liveGuestCompute, error) {
		if r.gErr != nil {
			return nil, r.gErr
		}
		g := r.guest[min(n, len(r.guest)-1)]
		n++
		cp := *g
		return &cp, nil
	}
	liveResizeCHPid = func(string) int { return 4242 }
	liveResizeProcRoot = proc
	liveResizeSetProps = func(unit string, props []string) error {
		r.props = append(r.props, append([]string{unit}, props...))
		return nil
	}
	liveResizePoll, liveResizeSettle = time.Millisecond, 200*time.Millisecond
	vmsMu.Lock()
	vms[id] = &vmEntry{apiSock: filepath.Join(r.dir, "api.sock"), cpu: 2, ramMb: 2048}
	vmsMu.Unlock()
	t.Cleanup(func() {
		liveResizeGuest, liveResizeCHPid, liveResizeProcRoot, liveResizeSetProps, liveResizePoll, liveResizeSettle = oldGuest, oldPid, oldProc, oldSet, oldPoll, oldSettle
		vmsMu.Lock()
		delete(vms, id)
		vmsMu.Unlock()
	})
	return r
}

func TestResizeLiveGrowsCPUAndMemory(t *testing.T) {
	id := "sbx_lr_grow"
	r := newLiveResizeRig(t, id,
		chInfoJSON("Running", 2, 16, 2048, 14336, 0, 2048),
		chInfoJSON("Running", 4, 16, 2048, 14336, 2048, 4096))
	r.guest = []*liveGuestCompute{
		{CPUsOnline: 2, CPUsPresent: 2, MemTotalKB: 2 << 20, VirtioMem: true}, // preflight
		{CPUsOnline: 4, CPUsPresent: 4, MemTotalKB: 4 << 20, VirtioMem: true, Onlined: []int{2, 3}},
	}
	res, err := resizeSandboxLive(id, 4, 4096)
	if err != nil {
		t.Fatal(err)
	}
	if c := r.calls(t); len(c) != 1 || c[0] != "resize --cpus 4 --memory 4096M" {
		t.Fatalf("ch-remote calls %q", c)
	}
	// The caps went up BEFORE the hypervisor grew, and only once.
	if len(r.props) != 1 || r.props[0][0] != "pt-vm-"+id+"-1.scope" ||
		strings.Join(r.props[0][1:], " ") != "CPUWeight=400 CPUQuota=400% MemoryHigh=8384M MemoryMax=8448M" {
		t.Fatalf("cgroup props %q", r.props)
	}
	if res["cpu"] != 4 || res["ramMb"] != 4096 || res["partial"] != false || res["maxCpu"] != 16 || res["maxRamMb"] != 16384 {
		t.Fatalf("result %v", res)
	}
	vmsMu.Lock()
	v := vms[id]
	vmsMu.Unlock()
	if v.cpu != 4 || v.ramMb != 4096 {
		t.Fatalf("vmEntry %dc/%dm; a stop snapshot would record the old size", v.cpu, v.ramMb)
	}
}

func TestResizeLiveCPUShrinkLowersTheQuotaAfterwards(t *testing.T) {
	id := "sbx_lr_shrink"
	r := newLiveResizeRig(t, id,
		chInfoJSON("Running", 8, 16, 2048, 14336, 0, 2048),
		chInfoJSON("Running", 2, 16, 2048, 14336, 0, 2048))
	r.guest = []*liveGuestCompute{{CPUsOnline: 8, CPUsPresent: 8, VirtioMem: true}, {CPUsOnline: 2, CPUsPresent: 2, VirtioMem: true}}
	res, err := resizeSandboxLive(id, 2, 2048)
	if err != nil {
		t.Fatal(err)
	}
	if c := r.calls(t); len(c) != 1 || c[0] != "resize --cpus 2" {
		t.Fatalf("ch-remote calls %q (memory must not be sent unchanged: CH refuses an identical size)", c)
	}
	if len(r.props) != 2 || strings.Join(r.props[1][1:], " ") != "CPUWeight=200 CPUQuota=200%" {
		t.Fatalf("props %q: the quota must drop after the eject and memory caps must stay", r.props)
	}
	if res["cpu"] != 2 || res["partial"] != false {
		t.Fatalf("result %v", res)
	}
}

func TestResizeLiveMemoryShrinkCanLandPartly(t *testing.T) {
	id := "sbx_lr_partial"
	// Asked 8192 -> 4096; the guest could only empty 2 GiB of movable blocks.
	r := newLiveResizeRig(t, id,
		chInfoJSON("Running", 2, 16, 2048, 14336, 6144, 8192),
		chInfoJSON("Running", 2, 16, 2048, 14336, 2048, 6144))
	r.guest = []*liveGuestCompute{{CPUsOnline: 2, CPUsPresent: 2, VirtioMem: true, MemTotalKB: 6 << 20}}
	res, err := resizeSandboxLive(id, 2, 4096)
	if err != nil {
		t.Fatal(err)
	}
	if res["partial"] != true || res["ramMb"] != 6144 || res["requestedRamMb"] != 4096 || res["fromRamMb"] != 8192 {
		t.Fatalf("result %v", res)
	}
	if len(r.props) != 1 || !strings.Contains(strings.Join(r.props[0], " "), "MemoryMax=16640M") {
		t.Fatalf("props %q: a shrink must leave the memory cap at the larger size", r.props)
	}
	// The hypervisor is then told the size the guest kept, so the guest stops
	// unplugging behind a row that bills it for 6144.
	// First the request, then (it stopped moving) nudges of one device block
	// up and back, at most three, then the size the guest kept.
	calls := r.calls(t)
	if len(calls) < 2 || calls[0] != "resize --memory 4096M" || calls[len(calls)-1] != "resize --memory 6144M" {
		t.Fatalf("ch-remote calls %q", calls)
	}
	for i, c := range calls[1 : len(calls)-1] {
		if want := []string{"resize --memory 4098M", "resize --memory 4096M"}[i%2]; c != want {
			t.Fatalf("nudge %d = %q, want %q (all: %q)", i, c, want, calls)
		}
	}
	if n := len(calls) - 2; n > 6 || n%2 != 0 {
		t.Fatalf("%d nudge calls: %q", n, calls)
	}
	vmsMu.Lock()
	got := vms[id].ramMb
	vmsMu.Unlock()
	if got != 6144 {
		t.Fatalf("entry ram %d, want the 6144 the VM kept", got)
	}
}

func TestResizeLiveStopsWaitingWhenAShrinkStalls(t *testing.T) {
	id := "sbx_lr_stall"
	r := newLiveResizeRig(t, id,
		chInfoJSON("Running", 2, 16, 2048, 14336, 6144, 8192),
		chInfoJSON("Running", 2, 16, 2048, 14336, 2048, 8000))
	r.guest = []*liveGuestCompute{{CPUsOnline: 2, CPUsPresent: 2, VirtioMem: true}}
	oldSettle, oldStall := liveResizeSettle, liveResizeStall
	liveResizeSettle, liveResizeStall = 30*time.Second, 300*time.Millisecond
	t.Cleanup(func() { liveResizeSettle, liveResizeStall = oldSettle, oldStall })
	t0 := time.Now()
	res, err := resizeSandboxLive(id, 2, 4096)
	if err != nil {
		t.Fatal(err)
	}
	if d := time.Since(t0); d > 5*time.Second {
		t.Fatalf("waited %s on a shrink that stopped moving", d)
	}
	if res["partial"] != true || res["ramMb"] != 8000 {
		t.Fatalf("result %v", res)
	}
}

func TestResizeLiveRefusesWithoutTouchingTheVM(t *testing.T) {
	for name, tc := range map[string]struct {
		info    string
		guest   *liveGuestCompute
		gErr    error
		cpu     int
		ram     int
		refusal string
	}{
		"over the boot max":          {chInfoJSON("Running", 2, 4, 2048, 0, 0, 2048), &liveGuestCompute{CPUsOnline: 2, VirtioMem: true}, nil, 8, 2048, "above this boot's maximum of 4"},
		"an old guest agent":         {chInfoJSON("Running", 2, 16, 2048, 14336, 0, 2048), nil, &guestOpError{"unknown op: cpu_online"}, 4, 2048, "predates live resize"},
		"no virtio_mem in the guest": {chInfoJSON("Running", 2, 16, 2048, 14336, 0, 2048), &liveGuestCompute{CPUsOnline: 2}, nil, 2, 4096, "no virtio_mem driver"},
		"a historical boot":          {chInfoJSON("Running", 2, 2, 2048, 0, 0, 2048), &liveGuestCompute{CPUsOnline: 2}, nil, 2, 4096, "no memory hotplug"},
	} {
		t.Run(name, func(t *testing.T) {
			id := "sbx_lr_refuse"
			r := newLiveResizeRig(t, id, tc.info, "")
			r.gErr = tc.gErr
			if tc.guest != nil {
				r.guest = []*liveGuestCompute{tc.guest}
			}
			_, err := resizeSandboxLive(id, tc.cpu, tc.ram)
			if err == nil || !strings.HasPrefix(err.Error(), liveResizeUnsupported) || !strings.Contains(err.Error(), tc.refusal) {
				t.Fatalf("err = %v, want refusal %q", err, tc.refusal)
			}
			if len(r.calls(t)) != 0 || len(r.props) != 0 {
				t.Fatalf("a refusal changed the VM: calls %q props %q", r.calls(t), r.props)
			}
			if !isSubjectGoneFailure("sandbox.resize_live", err.Error()) {
				t.Fatal("a refusal the control plane falls back from must not page")
			}
		})
	}
}

func TestResizeLiveOnAVMThatIsNotHere(t *testing.T) {
	_, err := resizeSandboxLive("sbx_lr_absent", 2, 2048)
	if err == nil || !strings.Contains(err.Error(), "not running on this host") {
		t.Fatalf("err = %v", err)
	}
	if !isSubjectGoneFailure("sandbox.resize_live", err.Error()) {
		t.Fatal("a box that stopped first is the ordinary race, not a page")
	}
	if isSubjectGoneFailure("sandbox.resize_live", "resize_live: ch-remote resize --cpus 4: exit status 1: boom") {
		t.Fatal("a hypervisor failure must still page")
	}
}

func TestRecoveredVMKeepsTheMemoryItGrewTo(t *testing.T) {
	root := t.TempDir()
	prev := dataRoot
	dataRoot = root
	t.Cleanup(func() { dataRoot = prev })
	jail := filepath.Join(root, "vms", "sbx_lr_recover")
	_ = os.MkdirAll(jail, 0o755)
	_ = os.WriteFile(filepath.Join(jail, "api.sock"), nil, 0o644)
	shim := t.TempDir()
	info := chInfoJSON("Running", 6, 16, 2048, 14336, 4096, 6144)
	_ = os.WriteFile(filepath.Join(shim, "info.json"), []byte(info), 0o644)
	_ = os.WriteFile(filepath.Join(shim, "ch-remote"), []byte("#!/bin/sh\ncat "+filepath.Join(shim, "info.json")+"\n"), 0o755)
	t.Setenv("PATH", shim+string(os.PathListSeparator)+os.Getenv("PATH"))
	v, err := entryFromDiskT("sbx_lr_recover", 2*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if v.cpu != 6 || v.ramMb != 6144 {
		t.Fatalf("recovered %dc/%dm, want 6c/6144m (boot 2048 + 4096 hotplugged)", v.cpu, v.ramMb)
	}
}

func TestShrinkStopsAtWhatTheGuestUses(t *testing.T) {
	c, _ := parseCHCompute([]byte(chInfoJSON("Running", 2, 16, 4096, 28672, 12288, 16384)))
	// Guest: 16 GB VM, MemTotal 15.8 GiB, 12 GiB of it in use.
	g := &liveGuestCompute{MemTotalKB: 16199 << 10, MemAvailableKB: (16199 - 12288) << 10}
	target, inUse := liveShrinkTarget(c, g, 4096)
	// 12288 counted in use, less the 192 MiB memmap of the 12 GiB removed:
	// 12096 + 185 the kernel reserved + 1512 margin = 13793 -> 13824 (128 MiB
	// blocks above 4096).
	if inUse != 12096 || target != 13824 {
		t.Fatalf("target %d, in use %d", target, inUse)
	}
	// A freshly grown guest counts the memmap of what it grew by as used.
	big, _ := parseCHCompute([]byte(chInfoJSON("Running", 8, 16, 4096, 28672, 28672, 32768)))
	if target, _ := liveShrinkTarget(big, &liveGuestCompute{MemTotalKB: 32581 << 10, MemAvailableKB: (32581 - 2970) << 10}, 4096); target != 4096 {
		t.Fatalf("32 -> 4 GiB with 2.9 GiB counted in use: target %d", target)
	}
	// Swapped out (zram) counts as in use, whole: 6 GiB resident plus 4 GiB
	// in swap is 10 GiB. 10240 - 192 memmap = 10048 + 185 + 1256 margin =
	// 11489 -> 11520.
	sw := &liveGuestCompute{MemTotalKB: 16199 << 10, MemAvailableKB: (16199 - 6144) << 10, SwapTotalKB: 4096 << 10, SwapFreeKB: 0}
	if target, inUse := liveShrinkTarget(c, sw, 4096); inUse != 10048 || target != 11520 {
		t.Fatalf("with 4 GiB swapped out: target %d, in use %d", target, inUse)
	}
	// An empty swap changes nothing.
	sw0 := &liveGuestCompute{MemTotalKB: 16199 << 10, MemAvailableKB: (16199 - 12288) << 10, SwapTotalKB: 4096 << 10, SwapFreeKB: 4096 << 10}
	if target, inUse := liveShrinkTarget(c, sw0, 4096); inUse != 12096 || target != 13824 {
		t.Fatalf("empty swap: target %d, in use %d", target, inUse)
	}
	// An idle guest goes all the way down.
	if target, _ := liveShrinkTarget(c, &liveGuestCompute{MemTotalKB: 16199 << 10, MemAvailableKB: 15500 << 10}, 4096); target != 4096 {
		t.Fatalf("idle target %d", target)
	}
	// An older guest agent (no MemAvailable) shrinks as asked.
	if target, inUse := liveShrinkTarget(c, &liveGuestCompute{MemTotalKB: 16199 << 10}, 4096); target != 4096 || inUse != 0 {
		t.Fatalf("old agent target %d", target)
	}
	// Using all of it: nothing to give back, never above where it is.
	if target, _ := liveShrinkTarget(c, &liveGuestCompute{MemTotalKB: 16199 << 10, MemAvailableKB: 100 << 10}, 4096); target != 16384 {
		t.Fatalf("full target %d", target)
	}
}

func TestResizeLiveShrinkKeepsWhatTheGuestUses(t *testing.T) {
	id := "sbx_lr_inuse"
	r := newLiveResizeRig(t, id,
		chInfoJSON("Running", 2, 16, 4096, 28672, 12288, 16384),
		chInfoJSON("Running", 2, 16, 4096, 28672, 9728, 13824))
	r.guest = []*liveGuestCompute{{CPUsOnline: 2, CPUsPresent: 2, VirtioMem: true, MemTotalKB: 16199 << 10, MemAvailableKB: (16199 - 12288) << 10}}
	res, err := resizeSandboxLive(id, 2, 4096)
	if err != nil {
		t.Fatal(err)
	}
	if calls := r.calls(t); len(calls) != 1 || calls[0] != "resize --memory 13824M" {
		t.Fatalf("ch-remote calls %q", calls)
	}
	if res["partial"] != true || res["ramMb"] != 13824 || res["requestedRamMb"] != 4096 || res["inUseMb"] != 12096 {
		t.Fatalf("result %v", res)
	}
}

func TestFreePageReportingIsOptInAndRootOnly(t *testing.T) {
	t.Setenv("PT_GUEST_FREE_PAGE_REPORTING", "")
	if a := freePageReportingArgs("sbx_fpr", 0, true); a != nil {
		t.Fatalf("off by default, got %v", a)
	}
	t.Setenv("PT_GUEST_FREE_PAGE_REPORTING", "1")
	if a := freePageReportingArgs("sbx_fpr", 0, true); strings.Join(a, " ") != "--balloon size=0,deflate_on_oom=on,free_page_reporting=on" {
		t.Fatalf("got %v", a)
	}
	t.Setenv("PT_GUEST_FREE_PAGE_REPORTING_SNAPSHOTS", "")
	for name, a := range map[string][]string{
		"a disk box (memory snapshots)": freePageReportingArgs("sbx_fpr", 0, false),
		"gpu":                           freePageReportingArgs("sbx_fpr", 1, true),
		"boot test":                     freePageReportingArgs("boottest-x", 0, true),
	} {
		if a != nil {
			t.Errorf("%s got a balloon: %v", name, a)
		}
	}
}

// A box whose stop is a memory snapshot gets the balloon only with the second
// flag, so its freed RAM leaves the stop image; builders, boot tests and GPU
// boxes never do, and the second flag alone does nothing.
func TestFreePageReportingForMemorySnapshotBootsNeedsItsOwnFlag(t *testing.T) {
	want := "--balloon size=0,deflate_on_oom=on,free_page_reporting=on"
	t.Setenv("PT_GUEST_FREE_PAGE_REPORTING", "")
	t.Setenv("PT_GUEST_FREE_PAGE_REPORTING_SNAPSHOTS", "1")
	if a := freePageReportingArgs("sbx_fprs", 0, false); a != nil {
		t.Fatalf("the snapshot flag alone must not add a balloon, got %v", a)
	}
	t.Setenv("PT_GUEST_FREE_PAGE_REPORTING", "1")
	if a := freePageReportingArgs("sbx_fprs", 0, false); strings.Join(a, " ") != want {
		t.Fatalf("memory-snapshot boot with both flags: got %v", a)
	}
	if a := freePageReportingArgs("sbx_fprs", 0, true); strings.Join(a, " ") != want {
		t.Fatalf("root-volume boot: got %v", a)
	}
	noteLiveResizeOptOut("sbx_fprs_builder", true)
	defer noteLiveResizeOptOut("sbx_fprs_builder", false)
	for name, a := range map[string][]string{
		"warm-pool builder": freePageReportingArgs("sbx_fprs_builder", 0, false),
		"gpu":               freePageReportingArgs("sbx_fprs", 1, false),
		"boot test":         freePageReportingArgs("boottest-y", 0, false),
	} {
		if a != nil {
			t.Errorf("%s got a balloon: %v", name, a)
		}
	}
	src, _ := os.ReadFile("main.go")
	if !strings.Contains(string(src), "freePageReportingArgs(sandboxID, gpus, rootVol)") {
		t.Fatal("startVMAt does not build the balloon through freePageReportingArgs")
	}
}

// The register metadata says which boots get the balloon, in the words the admin table shows.
func TestFreePageReportingModeIsRegistered(t *testing.T) {
	for _, c := range []struct{ fpr, snaps, want string }{
		{"", "1", "off"}, {"0", "", "off"}, {"1", "", "root"}, {"on", "0", "root"}, {"1", "1", "all"}, {"true", "on", "all"},
	} {
		t.Setenv("PT_GUEST_FREE_PAGE_REPORTING", c.fpr)
		t.Setenv("PT_GUEST_FREE_PAGE_REPORTING_SNAPSHOTS", c.snaps)
		if got := freePageReportingMode(); got != c.want {
			t.Errorf("FPR=%q SNAPSHOTS=%q: got %q, want %q", c.fpr, c.snaps, got, c.want)
		}
	}
	src, _ := os.ReadFile("main.go")
	if !strings.Contains(string(src), `"freePageReporting": freePageReportingMode(),`) {
		t.Fatal("the register metadata does not carry freePageReporting")
	}
}

// An agent from before live resize answers cpu_online with "unknown op"; the
// same work runs through exec, and its output reads as the op's reply.
func TestOlderGuestAgentsAreResizedThroughExec(t *testing.T) {
	out := "present=4\nonline=0-3\nonlined= /sys/devices/system/cpu/cpu2 /sys/devices/system/cpu/cpu3\nmemtotal=16386356\nmemavail=15000000\nvirtio_mem=1\n"
	g := parseGuestComputeExec(out)
	if g == nil || g.CPUsOnline != 4 || g.CPUsPresent != 4 || g.MemTotalKB != 16386356 || g.MemAvailableKB != 15000000 || !g.VirtioMem {
		t.Fatalf("parsed %+v", g)
	}
	if g := parseGuestComputeExec("present=2\nonline=0,2-3\nmemtotal=100\nvirtio_mem=0\n"); g == nil || g.CPUsOnline != 3 || g.VirtioMem {
		t.Fatalf("parsed %+v", g)
	}
	// A shell that printed nothing useful is not a guest with zero CPUs.
	for _, bad := range []string{"", "sh: not found\n", "present=4\n"} {
		if g := parseGuestComputeExec(bad); g != nil {
			t.Fatalf("%q parsed as %+v", bad, g)
		}
	}
	// The script is POSIX sh.
	if b, err := exec.Command("sh", "-n", "-c", guestComputeScript).CombinedOutput(); err != nil {
		t.Fatalf("sh -n: %v: %s", err, b)
	}
	src, _ := os.ReadFile("live_resize.go")
	if !strings.Contains(string(src), `strings.Contains(opErr.msg, "unknown op") {
		return guestComputeViaExec(sandboxID)`) {
		t.Fatal("cpu_online no longer falls back to exec for an older agent")
	}
}

// The floor needs only the module disk: an older agent gets virtio_mem loaded
// through exec at boot (waitBootPlug), a current one loads it itself.
func TestTheFloorNeedsOnlyTheModuleDisk(t *testing.T) {
	src, _ := os.ReadFile("live_resize.go")
	i := strings.Index(string(src), "func liveResizePlugAtBoot() bool {")
	body := string(src)[i : i+strings.Index(string(src)[i:], "\n}")]
	if strings.Contains(body, "platformAgentEnabled") || !strings.Contains(body, `guestKmodDiskSpec() != ""`) {
		t.Fatalf("liveResizePlugAtBoot: %s", body)
	}
}

// A guest whose agent predates live resize never loads virtio_mem itself: the
// boot plug lands only once the host kicks it (guestComputeViaExec). The kick
// is the first thing done for a short guest, not something waited 2 s for.
// Prod 2026-11-04: every such boot's bootPlug was 2,261-2,314 ms (n=8 in an
// hour), of which the plug itself took ~260 ms.
func TestBootPlugKicksAnOldAgentAtOnce(t *testing.T) {
	const id = "sbx_bootplug_kick"
	oldGuest, oldInfo, oldPoll := liveResizeGuest, liveResizeInfo, liveResizePoll
	var mu sync.Mutex
	kicks := 0
	liveResizeGuest = func(string) (*liveGuestCompute, error) {
		mu.Lock()
		kicks++
		mu.Unlock()
		return &liveGuestCompute{VirtioMem: true}, nil
	}
	liveResizeInfo = func(string) (chCompute, error) {
		mu.Lock()
		defer mu.Unlock()
		if kicks == 0 {
			return chCompute{State: "Running", ActualMb: 2048}, nil // old agent: nothing plugged until kicked
		}
		return chCompute{State: "Running", ActualMb: 4096}, nil
	}
	liveResizePoll = 5 * time.Millisecond
	vmsMu.Lock()
	vms[id] = &vmEntry{apiSock: "/nonexistent/api.sock", liveRange: &liveResizeRange{MinRamMb: 2048, MaxRamMb: 16384, PlugMb: 2048}}
	vmsMu.Unlock()
	t.Cleanup(func() {
		liveResizeGuest, liveResizeInfo, liveResizePoll = oldGuest, oldInfo, oldPoll
		vmsMu.Lock()
		delete(vms, id)
		vmsMu.Unlock()
	})

	t0 := time.Now()
	waitBootPlug(id, 10*time.Second)
	took := time.Since(t0)
	mu.Lock()
	defer mu.Unlock()
	if kicks != 1 {
		t.Fatalf("kicks = %d, want 1", kicks)
	}
	if took > 500*time.Millisecond {
		t.Fatalf("waitBootPlug took %s for a guest that plugs as soon as it is kicked; want < 500ms", took)
	}
	vmsMu.Lock()
	plug := vms[id].liveRange.PlugMb
	vmsMu.Unlock()
	if plug != 0 {
		t.Fatalf("PlugMb = %d after the plug landed, want 0", plug)
	}
}
