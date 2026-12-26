package main

import (
	"encoding/binary"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/mdlayher/netlink"
	"golang.org/x/sys/unix"
)

// fakeNetSteps swaps every native step and both `ip` runners for recorders.
// nativeErr, when set, is what a native step answers.
type netCalls struct {
	mu     sync.Mutex
	native []string
	ip     []string
}

func (c *netCalls) add(native bool, s string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if native {
		c.native = append(c.native, s)
	} else {
		c.ip = append(c.ip, s)
	}
}

func fakeNetSteps(t *testing.T, nativeErr map[string]error) *netCalls {
	t.Helper()
	c := &netCalls{}
	oldAdd, oldUp, oldDel, oldNeigh := tapAddNative, linkUpNative, linkDelNative, neighShowNative
	oldBatch, oldCmd, oldJoin := runIPBatch, runIPCmd, bridgeJoinNative
	t.Cleanup(func() {
		tapAddNative, linkUpNative, linkDelNative, neighShowNative = oldAdd, oldUp, oldDel, oldNeigh
		runIPBatch, runIPCmd, bridgeJoinNative = oldBatch, oldCmd, oldJoin
	})
	step := func(name, subject string) error {
		c.add(true, name+" "+subject)
		return nativeErr[name]
	}
	tapAddNative = func(tap string) error { return step("tapadd", tap) }
	linkUpNative = func(tap string) error { return step("up", tap) }
	linkDelNative = func(tap string) error { return step("del", tap) }
	bridgeJoinNative = func(tap, br string) error { return step("master", tap+" "+br) }
	neighShowNative = func(ip string) (string, error) {
		if err := step("neigh", ip); err != nil {
			return "", err
		}
		return ip + " lladdr 02:42:00:00:01:02 REACHABLE\n", nil
	}
	runIPBatch = func(lines ...string) ([]byte, error) {
		c.add(false, "batch: "+strings.Join(lines, "; "))
		return nil, nil
	}
	runIPCmd = func(args ...string) ([]byte, error) {
		c.add(false, strings.Join(args, " "))
		if len(args) > 0 && args[0] == "neigh" {
			return []byte(args[2] + " lladdr 02:42:00:00:01:02 REACHABLE\n"), nil
		}
		return nil, nil
	}
	return c
}

// Off (unset, or anything but 1): every step is the `ip` command it always was,
// and nothing native runs.
func TestNetNoSpawnOffRunsTheCommands(t *testing.T) {
	for _, v := range []string{"", "0", "true", "yes"} {
		t.Setenv(envNetNoSpawn, v)
		c := fakeNetSteps(t, nil)
		tapCreate("pt-clo-1", true)
		tapCreate("pt-tap-2", false)
		tapJoinUp("pt-tap-2")
		linkDel("pt-clo-1")
		neighShow("10.42.1.2")
		want := []string{
			"batch: tuntap add dev pt-clo-1 mode tap; link set dev pt-clo-1 up",
			"tuntap add dev pt-tap-2 mode tap",
			"batch: link set dev pt-tap-2 master pt-br0; link set dev pt-tap-2 up",
			"link del dev pt-clo-1",
			"neigh show 10.42.1.2 dev pt-br0",
		}
		if strings.Join(c.ip, "\n") != strings.Join(want, "\n") || len(c.native) != 0 {
			t.Errorf("%s=%q: ip %q native %q, want ip %q and nothing native", envNetNoSpawn, v, c.ip, c.native, want)
		}
	}
}

// On: the same steps, in the same order, as kernel requests; no `ip` at all.
func TestNetNoSpawnOnAsksTheKernel(t *testing.T) {
	t.Setenv(envNetNoSpawn, "1")
	c := fakeNetSteps(t, nil)
	tapCreate("pt-clo-1", true)
	tapCreate("pt-tap-2", false)
	tapJoinUp("pt-tap-2")
	linkDel("pt-clo-1")
	if got := neighShow("10.42.1.2"); !neighResolved(strings.ToLower(got)) {
		t.Errorf("native neighbour read %q does not read as resolved", got)
	}
	want := []string{"tapadd pt-clo-1", "up pt-clo-1", "tapadd pt-tap-2", "master pt-tap-2 pt-br0", "up pt-tap-2", "del pt-clo-1", "neigh 10.42.1.2"}
	if strings.Join(c.native, "\n") != strings.Join(want, "\n") || len(c.ip) != 0 {
		t.Errorf("native %q ip %q, want native %q and no ip", c.native, c.ip, want)
	}
}

// A native step that fails runs the command it replaces; a TAP made but not
// brought up is removed first, so `ip tuntap add` does not find it in its way.
// A link already gone (ENODEV) is a delete done, with no command.
func TestNetNoSpawnFallsBackToTheCommand(t *testing.T) {
	t.Setenv(envNetNoSpawn, "1")
	c := fakeNetSteps(t, map[string]error{"up": unix.EPERM, "master": unix.EINVAL, "neigh": unix.EINVAL})
	tapCreate("pt-clo-1", true)
	tapJoinUp("pt-tap-2")
	neighShow("10.42.1.2")
	wantNative := []string{"tapadd pt-clo-1", "up pt-clo-1", "del pt-clo-1", "master pt-tap-2 pt-br0", "neigh 10.42.1.2"}
	wantIP := []string{
		"batch: tuntap add dev pt-clo-1 mode tap; link set dev pt-clo-1 up",
		"batch: link set dev pt-tap-2 master pt-br0; link set dev pt-tap-2 up",
		"neigh show 10.42.1.2 dev pt-br0",
	}
	if strings.Join(c.native, "\n") != strings.Join(wantNative, "\n") || strings.Join(c.ip, "\n") != strings.Join(wantIP, "\n") {
		t.Errorf("native %q ip %q, want native %q ip %q", c.native, c.ip, wantNative, wantIP)
	}

	c = fakeNetSteps(t, map[string]error{"del": unix.ENODEV})
	linkDel("pt-clo-9")
	if len(c.ip) != 0 {
		t.Errorf("a link already gone ran %q", c.ip)
	}
	c = fakeNetSteps(t, map[string]error{"del": unix.EBUSY})
	linkDel("pt-clo-9")
	if strings.Join(c.ip, "") != "link del dev pt-clo-9" {
		t.Errorf("a failed native delete ran %q, want the command", c.ip)
	}
}

// The steps' callers: a restore's detached TAP, a boot's TAP and join, a
// restore's join, a link delete and the verify's neighbour read all go
// through them, so the flag reaches every one.
func TestNetNoSpawnReachesTheCallers(t *testing.T) {
	t.Setenv(envNetNoSpawn, "1")
	dir := t.TempDir()
	oldDir := netClassDir
	netClassDir = dir
	t.Cleanup(func() { netClassDir = oldDir })
	oldAttach := restoreAttachFast.Load()
	restoreAttachFast.Store(false)
	t.Cleanup(func() { restoreAttachFast.Store(oldAttach) })
	setFairEnv(t, "", "", "", "", "")
	fakeTC(t, nil)
	fairActive.Store(nil)

	c := fakeNetSteps(t, nil)
	if err := os.MkdirAll(filepath.Join(dir, "pt-clo-5"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := setupTAPDetached("pt-clo-5", "02:42:00:00:01:05"); err != nil {
		t.Fatal(err)
	}
	if err := createTapLink("pt-tap-6"); err != nil {
		t.Fatal(err)
	}
	if err := joinTapBridge("pt-tap-6"); err != nil {
		t.Fatal(err)
	}
	if how, err := joinBridge("pt-clo-5"); err != nil || how != "native" {
		t.Errorf("restore join: %q %v, want native without flags.restore_attach_fast", how, err)
	}
	verifyNeigh("10.42.1.5")
	want := []string{"del pt-clo-5", "tapadd pt-clo-5", "up pt-clo-5", "tapadd pt-tap-6", "master pt-tap-6 pt-br0", "up pt-tap-6", "master pt-clo-5 pt-br0", "neigh 10.42.1.5"}
	if strings.Join(c.native, "\n") != strings.Join(want, "\n") || len(c.ip) != 0 {
		t.Errorf("native %q ip %q, want native %q and no ip", c.native, c.ip, want)
	}
}

// The requests' bytes: what `ip link set dev X up` and `ip link del dev X` ask.
func TestLinkRequestBytes(t *testing.T) {
	m, err := linkRequest(unix.RTM_NEWLINK, "pt-clo-7", unix.IFF_UP, unix.IFF_UP)
	if err != nil {
		t.Fatal(err)
	}
	if m.Header.Type != unix.RTM_NEWLINK || m.Header.Flags != netlink.Request|netlink.Acknowledge {
		t.Errorf("header %+v", m.Header)
	}
	d := m.Data
	if d[0] != unix.AF_UNSPEC || binary.NativeEndian.Uint32(d[4:8]) != 0 ||
		binary.NativeEndian.Uint32(d[8:12]) != unix.IFF_UP || binary.NativeEndian.Uint32(d[12:16]) != unix.IFF_UP {
		t.Errorf("ifinfomsg % x", d[:16])
	}
	attrs, err := netlink.UnmarshalAttributes(d[unix.SizeofIfInfomsg:])
	if err != nil || len(attrs) != 1 || attrs[0].Type != unix.IFLA_IFNAME || string(attrs[0].Data) != "pt-clo-7\x00" {
		t.Errorf("attrs %+v %v", attrs, err)
	}
	m, _ = linkRequest(unix.RTM_DELLINK, "pt-clo-7", 0, 0)
	if m.Header.Type != unix.RTM_DELLINK || binary.NativeEndian.Uint32(m.Data[8:12]) != 0 || binary.NativeEndian.Uint32(m.Data[12:16]) != 0 {
		t.Errorf("delete request %+v % x", m.Header, m.Data[:16])
	}
}

func neighBody(t *testing.T, state uint16, flags uint8, lladdr []byte) []byte {
	t.Helper()
	hdr := make([]byte, unix.SizeofNdMsg)
	hdr[0] = unix.AF_INET
	binary.NativeEndian.PutUint16(hdr[8:10], state)
	hdr[10] = flags
	as := []netlink.Attribute{{Type: unix.NDA_DST, Data: []byte{10, 42, 1, 2}}}
	if lladdr != nil {
		as = append(as, netlink.Attribute{Type: unix.NDA_LLADDR, Data: lladdr})
	}
	b, err := netlink.MarshalAttributes(as)
	if err != nil {
		t.Fatal(err)
	}
	return append(hdr, b...)
}

// The kernel's answer, printed as `ip neigh show` prints it, reads the same to
// neighResolved: resolved exactly when the entry carries a link-layer address
// and is neither FAILED nor INCOMPLETE; hidden when ip's filter hides it.
func TestFormatNeighReadsAsIPDoes(t *testing.T) {
	mac := []byte{2, 0x42, 0, 0, 1, 2}
	for _, tc := range []struct {
		state    uint16
		flags    uint8
		lladdr   []byte
		want     string
		resolved bool
	}{
		{unix.NUD_REACHABLE, 0, mac, "10.42.1.2 lladdr 02:42:00:00:01:02 REACHABLE \n", true},
		{unix.NUD_STALE, 0, mac, "10.42.1.2 lladdr 02:42:00:00:01:02 STALE \n", true},
		{unix.NUD_DELAY, unix.NTF_ROUTER, mac, "10.42.1.2 lladdr 02:42:00:00:01:02 router DELAY \n", true},
		{unix.NUD_INCOMPLETE, 0, nil, "10.42.1.2 INCOMPLETE \n", false},
		{unix.NUD_FAILED, 0, nil, "10.42.1.2 FAILED \n", false},
		{unix.NUD_NOARP, 0, mac, "", false},
		{0, 0, nil, "", false},
	} {
		got, err := formatNeigh("10.42.1.2", neighBody(t, tc.state, tc.flags, tc.lladdr))
		if err != nil || got != tc.want {
			t.Errorf("state %#x: %q %v, want %q", tc.state, got, err, tc.want)
		}
		if r := neighResolved(strings.ToLower(strings.TrimSpace(got))); r != tc.resolved {
			t.Errorf("state %#x: resolved %v, want %v", tc.state, r, tc.resolved)
		}
	}
}

// The minute's line counts what each step spawned, did natively and fell back
// on since the last line, and says nothing when nothing moved.
func TestNetHelpersLine(t *testing.T) {
	t.Setenv(envNetNoSpawn, "1")
	prev := map[string][3]int64{}
	netHelpersLine(prev)
	netStepTap.spawned.Add(2)
	netStepTap.native.Add(5)
	netStepNeigh.fellBack.Add(1)
	got := netHelpersLine(prev)
	if !strings.Contains(got, "tap=2/5/0") || !strings.Contains(got, "neigh=0/0/1") || !strings.Contains(got, "nospawn=true") {
		t.Errorf("line %q", got)
	}
	if again := netHelpersLine(prev); again != "" {
		t.Errorf("nothing moved, line %q", again)
	}
}

// networkd-dispatcher: stopped with the flag only while chrony's hook is its
// only hook, and only when it runs; started again without the flag only when
// the agent's marker says the agent stopped it.
func TestNetQuietDispatcher(t *testing.T) {
	type world struct {
		active  bool
		hooks   []string // <dir index>/<state>.d/<name>
		marker  bool
		linkDir bool // lib/routable.d is a link to a directory holding a foreign hook
	}
	for _, tc := range []struct {
		name       string
		on         bool
		w          world
		wantCalls  string
		wantMarker bool
	}{
		{"on, chrony's hook only", true, world{active: true, hooks: []string{"1/off.d/chrony-onoffline", "1/carrier.d/chrony-onoffline"}}, "is-active --quiet networkd-dispatcher.service|stop networkd-dispatcher.service|chronyc onoffline", true},
		{"on, no hooks", true, world{active: true}, "is-active --quiet networkd-dispatcher.service|stop networkd-dispatcher.service|chronyc onoffline", true},
		{"on, another hook", true, world{active: true, hooks: []string{"1/off.d/chrony-onoffline", "0/routable.d/50-ifup-hooks"}}, "", false},
		{"on, another hook behind a linked state directory", true, world{active: true, linkDir: true}, "", false},
		{"on, a hook added after the agent stopped it", true, world{active: false, marker: true, hooks: []string{"0/routable.d/50-ifup-hooks"}}, "start networkd-dispatcher.service", false},
		{"on, already stopped by the agent", true, world{active: false, marker: true, hooks: []string{"1/off.d/chrony-onoffline"}}, "is-active --quiet networkd-dispatcher.service", true},
		{"on, not running", true, world{active: false}, "is-active --quiet networkd-dispatcher.service", false},
		{"off, the agent stopped it", false, world{marker: true}, "start networkd-dispatcher.service", false},
		{"off, someone else stopped it", false, world{}, "", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			dirs := []string{filepath.Join(root, "etc"), filepath.Join(root, "lib")}
			for _, d := range dirs {
				for _, st := range []string{"off.d", "routable.d", "carrier.d"} {
					if tc.w.linkDir && d == dirs[1] && st == "routable.d" {
						elsewhere := filepath.Join(root, "elsewhere")
						os.MkdirAll(elsewhere, 0o755)
						os.WriteFile(filepath.Join(elsewhere, "50-ifup-hooks"), nil, 0o755)
						os.Symlink(elsewhere, filepath.Join(d, st))
						continue
					}
					os.MkdirAll(filepath.Join(d, st), 0o755)
				}
			}
			for _, h := range tc.w.hooks {
				i := int(h[0] - '0')
				os.WriteFile(filepath.Join(dirs[i], h[2:]), nil, 0o755)
			}
			marker := filepath.Join(root, "run", "platinum", "marker")
			if tc.w.marker {
				os.MkdirAll(filepath.Dir(marker), 0o755)
				os.WriteFile(marker, nil, 0o644)
			}
			var calls []string
			oldDirs, oldMarker, oldRun, oldChrony := dispatcherHookDirs, dispatcherMarker, runSystemctl, runChronyOnoffline
			dispatcherHookDirs, dispatcherMarker = dirs, marker
			runChronyOnoffline = func() ([]byte, error) { calls = append(calls, "chronyc onoffline"); return nil, nil }
			runSystemctl = func(args ...string) ([]byte, error) {
				calls = append(calls, strings.Join(args, " "))
				if args[0] == "is-active" && !tc.w.active {
					return nil, errors.New("exit status 3")
				}
				return nil, nil
			}
			t.Cleanup(func() {
				dispatcherHookDirs, dispatcherMarker, runSystemctl, runChronyOnoffline = oldDirs, oldMarker, oldRun, oldChrony
			})
			netQuietDispatcher(tc.on)
			if got := strings.Join(calls, "|"); got != tc.wantCalls {
				t.Errorf("systemctl %q, want %q", got, tc.wantCalls)
			}
			_, err := os.Stat(marker)
			if (err == nil) != tc.wantMarker {
				t.Errorf("marker present %v, want %v", err == nil, tc.wantMarker)
			}
		})
	}
}
