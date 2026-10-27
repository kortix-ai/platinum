package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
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
	lr := &liveResizeBoot{MaxCPU: 16, HotplugMb: 14336}
	if got := chCPUsArg(2, lr); got != "boot=2,max=16,max_phys_bits=39" {
		t.Fatalf("cpus = %q", got)
	}
	if got := chMemoryArg(2048, lr); got != "size=2048M,thp=on,shared=on,hotplug_method=virtio-mem,hotplug_size=14336M" {
		t.Fatalf("memory = %q", got)
	}
	if got := liveResizeCmdline(lr); got != " memhp_default_state=online memory_hotplug.online_policy=auto-movable" {
		t.Fatalf("cmdline = %q", got)
	}
}

func TestPlanLiveResizeBoot(t *testing.T) {
	type c struct {
		mode              string
		optOut, rootVol   bool
		gpus, cpu, ramMb  int
		hostCPUs          int
		capCPU, capRamMb  int
		ok                bool
		maxCPU, hotplugMb int
	}
	for name, tc := range map[string]c{
		"off":                               {mode: "off", cpu: 2, ramMb: 2048, hostCPUs: 32, capCPU: 16, capRamMb: 32768},
		"all":                               {mode: "all", cpu: 2, ramMb: 2048, hostCPUs: 32, capCPU: 16, capRamMb: 32768, ok: true, maxCPU: 16, hotplugMb: 14336},
		"boot is at least an eighth of max": {mode: "all", cpu: 1, ramMb: 1024, hostCPUs: 32, capCPU: 16, capRamMb: 32768, ok: true, maxCPU: 16, hotplugMb: 7168},
		"capped by the host's own cores":    {mode: "all", cpu: 2, ramMb: 4096, hostCPUs: 6, capCPU: 16, capRamMb: 32768, ok: true, maxCPU: 6, hotplugMb: 28672},
		"region is 128 MiB aligned":         {mode: "all", cpu: 2, ramMb: 1000, hostCPUs: 32, capCPU: 2, capRamMb: 1300, ok: true, maxCPU: 2, hotplugMb: 256},
		"no headroom at all":                {mode: "all", cpu: 16, ramMb: 32768, hostCPUs: 32, capCPU: 16, capRamMb: 32768},
		"cpu only":                          {mode: "all", cpu: 2, ramMb: 32768, hostCPUs: 32, capCPU: 16, capRamMb: 32768, ok: true, maxCPU: 16},
		"opted out (warm builder)":          {mode: "all", optOut: true, cpu: 2, ramMb: 2048, hostCPUs: 32, capCPU: 16, capRamMb: 32768},
		"gpu boxes never":                   {mode: "all", gpus: 1, cpu: 2, ramMb: 2048, hostCPUs: 32, capCPU: 16, capRamMb: 32768},
		"root mode skips a disk box":        {mode: "root", cpu: 2, ramMb: 2048, hostCPUs: 32, capCPU: 16, capRamMb: 32768},
		"root mode takes a root-volume box": {mode: "root", rootVol: true, cpu: 2, ramMb: 2048, hostCPUs: 32, capCPU: 16, capRamMb: 32768, ok: true, maxCPU: 16, hotplugMb: 14336},
		"booting above the cap keeps boot":  {mode: "all", cpu: 20, ramMb: 2048, hostCPUs: 32, capCPU: 16, capRamMb: 32768, ok: true, maxCPU: 20, hotplugMb: 14336},
	} {
		b, ok := planLiveResizeBoot(tc.mode, tc.optOut, tc.rootVol, tc.gpus, tc.cpu, tc.ramMb, tc.hostCPUs, tc.capCPU, tc.capRamMb)
		if ok != tc.ok || (ok && (b.MaxCPU != tc.maxCPU || b.HotplugMb != tc.hotplugMb)) {
			t.Errorf("%s: got %+v ok=%v, want max=%d hotplug=%d ok=%v", name, b, ok, tc.maxCPU, tc.hotplugMb, tc.ok)
		}
		if ok && b.maxRamMb(tc.ramMb) > tc.ramMb*liveResizeMaxRamRatio {
			t.Errorf("%s: max %d is more than %dx the boot size", name, b.maxRamMb(tc.ramMb), liveResizeMaxRamRatio)
		}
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
