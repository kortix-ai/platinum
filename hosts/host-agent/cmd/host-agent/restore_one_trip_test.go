package main

import (
	"encoding/base64"
	"errors"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// fakeInitGuest answers one restore_init on the far end of a pipe: it decodes
// the request into got and writes the given frames back.
func fakeInitGuest(t *testing.T, got *map[string]any, frames ...any) net.Conn {
	t.Helper()
	host, guest := net.Pipe()
	go func() {
		defer guest.Close()
		var req map[string]any
		if err := readJSON(guest, &req, 5*time.Second); err != nil {
			return
		}
		*got = req
		for _, f := range frames {
			if err := writeJSON(guest, f); err != nil {
				return
			}
		}
		// Hold the pipe until the host is done reading.
		buf := make([]byte, 1)
		_, _ = guest.Read(buf)
	}()
	t.Cleanup(func() { host.Close() })
	return host
}

func testImage(t *testing.T) cloneImage {
	t.Helper()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "state.json"), []byte("{}"), 0o644); err != nil {
		t.Fatal(err)
	}
	return cloneImage{snapDir: dir}
}

func okFirst(mac string) map[string]any {
	return map[string]any{"ok": true,
		"reseed": map[string]any{"reseeded": true, "took_us": 40},
		"move":   map[string]any{"mac": mac, "live": true, "settled": true, "ip6_notified": true, "link_local": "swapped", "garp": true, "took_us": 600}}
}

// One request carries the whole setup: the reseed's entropy and the sandbox's
// identity, reconfigure_net's fields, and the env file the env exec would have
// written (with the browser guard's kind). The first answer is read at once; the
// second (env and identity) when the restore asks for it, after which the
// connection is closed. On main there is no restore_init and no startRestoreInit.
func TestStartRestoreInitSendsTheWholeSetupInOneRequest(t *testing.T) {
	var got map[string]any
	conn := fakeInitGuest(t, &got, okFirst("02:42:0a:2a:01:05"),
		map[string]any{"ok": true, "reseed": map[string]any{"reseeded": true, "identity_changed": true, "machine_id": true},
			"init": map[string]any{"env_written": true, "guard": "browser"}})
	env := map[string]string{"PT_BROWSER_KIND": "chrome", "HELLO": "line1\nline2"}
	ot, err := startRestoreInit("sbx_one", conn, testImage(t), "10.42.1.5", "02:42:0a:2a:01:05", false, env)
	if err != nil {
		t.Fatal(err)
	}
	if got["op"] != "restore_init" || got["identity"] != "sbx_one" || got["new_identity"] != true {
		t.Fatalf("request: %v", got)
	}
	ent, _ := base64.StdEncoding.DecodeString(got["entropy"].(string))
	if len(ent) != hygieneEntropyBytes {
		t.Fatalf("entropy: %d bytes", len(ent))
	}
	for k, v := range map[string]any{"ip": "10.42.1.5", "mac": "02:42:0a:2a:01:05", "gateway": hostGwIP, "iface": "eth0", "mask": float64(netmaskBits)} {
		if got[k] != v {
			t.Fatalf("%s = %v, want %v", k, got[k], v)
		}
	}
	if got["ip6"] == nil && got["clear_ip6"] != true {
		t.Fatalf("no IPv6 half: %v", got)
	}
	ef, _ := base64.StdEncoding.DecodeString(got["env_file"].(string))
	lines := func(s string) []string { l := strings.Split(strings.TrimSpace(s), "\n"); sort.Strings(l); return l }
	if strings.Join(lines(string(ef)), "|") != strings.Join(lines(buildPtEnvFile(env)), "|") || got["guard_kind"] != "browser" {
		t.Fatalf("env %q guard %v, want the env exec's file and the browser guard", ef, got["guard_kind"])
	}
	if !ot.moved {
		t.Fatal("a live move onto the new MAC was not taken as moved")
	}
	if !ot.envWritten() {
		t.Fatal("the second answer's env write was not seen")
	}
	h := ot.hygiene()
	if h.path != "one-trip" || !h.report.Reseeded || !h.report.IdentityChanged {
		t.Fatalf("hygiene %+v", h)
	}
	if _, err := conn.Write([]byte{0}); err == nil {
		t.Fatal("the connection is still open after the second answer")
	}
}

// An agent from before the op answers "unknown op": the restore goes the old way,
// and the image is remembered so its next restores do not ask again. A re-captured
// image (a new state.json) is asked again.
func TestStartRestoreInitFallsBackForAnOldAgent(t *testing.T) {
	img := testImage(t)
	var got map[string]any
	conn := fakeInitGuest(t, &got, map[string]any{"ok": false, "error": "unknown op: restore_init"})
	if _, err := startRestoreInit("sbx_old", conn, img, "10.42.1.6", "02:42:0a:2a:01:06", false, nil); !errors.Is(err, errRestoreInitOld) {
		t.Fatalf("err = %v, want errRestoreInitOld", err)
	}
	if !restoreInitKnownOld(img) {
		t.Fatal("the image was not remembered as old")
	}
	time.Sleep(10 * time.Millisecond)
	if err := os.WriteFile(filepath.Join(img.snapDir, "state.json"), []byte(`{"recaptured":1}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if restoreInitKnownOld(img) {
		t.Fatal("a re-captured image is still taken for the old one")
	}
}

// A guest that does not confirm its reseed is refused, whatever else it did: the
// restore must never join a clone to the network on its template's CRNG.
func TestStartRestoreInitRefusesAGuestThatDidNotReseed(t *testing.T) {
	for name, first := range map[string]any{
		"reseed failed":       map[string]any{"ok": false, "error": "reseed: RNDADDENTROPY: operation not permitted", "reseed": map[string]any{}},
		"no reseed":           map[string]any{"ok": true, "move": map[string]any{"mac": "02:42:0a:2a:01:07", "live": true}},
		"not reseeded":        map[string]any{"ok": true, "reseed": map[string]any{"reseeded": false}},
		"bad request":         map[string]any{"ok": false, "error": "restore_init: invalid mac"},
		"no answer (timeout)": nil,
	} {
		t.Run(name, func(t *testing.T) {
			var got map[string]any
			frames := []any{}
			if first != nil {
				frames = append(frames, first)
			}
			conn := fakeInitGuest(t, &got, frames...)
			if first == nil {
				restoreInitFirstWait = 200 * time.Millisecond
				t.Cleanup(func() { restoreInitFirstWait = 30 * time.Second })
			}
			ot, err := startRestoreInit("sbx_noseed", conn, testImage(t), "10.42.1.7", "02:42:0a:2a:01:07", false, nil)
			if err == nil || errors.Is(err, errRestoreInitOld) || ot != nil {
				t.Fatalf("ot=%v err=%v: want a refusal", ot, err)
			}
		})
	}
}

// A move the guest reports failed, or one that left another MAC, is not taken as
// moved: the restore moves the guest the old way (reconfigure_net, verify, settle).
func TestStartRestoreInitMovedOnlyOnTheNewMAC(t *testing.T) {
	for name, move := range map[string]map[string]any{
		"failed":             {"mac": "02:42:0a:2a:01:08", "error": "addr add: file exists"},
		"other mac":          {"mac": "02:42:00:00:00:07", "live": true, "settled": true},
		"bounced, unsettled": {"mac": "02:42:0a:2a:01:08", "bounced": true, "settled": false},
		"IPv6 unannounced":   {"mac": "02:42:0a:2a:01:08", "live": true, "settled": true, "ip6_notified": false},
		"no report":          nil,
	} {
		t.Run(name, func(t *testing.T) {
			first := map[string]any{"ok": true, "reseed": map[string]any{"reseeded": true}}
			if move != nil {
				first["move"] = move
			}
			var got map[string]any
			conn := fakeInitGuest(t, &got, first)
			ot, err := startRestoreInit("sbx_nomove", conn, testImage(t), "10.42.1.8", "02:42:0a:2a:01:08", false, nil)
			if err != nil {
				t.Fatal(err)
			}
			if ot.moved {
				t.Fatal("taken as moved")
			}
		})
	}
}

// The second answer says what the identity step found. An image with a 3072-bit
// RSA host key gets a pre-generated one in its next restore's request, so its
// guest does not search for primes on its one vCPU (clone_hygiene.go's pool).
func TestStartRestoreInitBringsAnRSAKeyOnceTheImageHasOne(t *testing.T) {
	prev := rsaHostKeys
	rsaHostKeys = &hostKeyPool{size: 1, gen: func() (providedKey, error) {
		return providedKey{Private: "PRIV", Public: "ssh-rsa AAAA", Bits: rsaHostKeyBits}, nil
	}}
	t.Cleanup(func() { rsaHostKeys = prev })
	rsaHostKeys.take() // start the fill
	img := testImage(t)
	second := map[string]any{"ok": true, "reseed": map[string]any{"reseeded": true, "rsa_host_bits": rsaHostKeyBits}}
	var got map[string]any
	ot, err := startRestoreInit("sbx_rsa1", fakeInitGuest(t, &got, okFirst("02:42:0a:2a:01:09"), second), img, "10.42.1.9", "02:42:0a:2a:01:09", false, nil)
	if err != nil {
		t.Fatal(err)
	}
	if got["ssh_host_keys"] != nil {
		t.Fatal("a key was brought before the image was known to have an RSA host key")
	}
	if _, err := ot.wait(); err != nil {
		t.Fatal(err)
	}
	time.Sleep(20 * time.Millisecond) // the pool's fill
	if _, err := startRestoreInit("sbx_rsa2", fakeInitGuest(t, &got, okFirst("02:42:0a:2a:01:0a")), img, "10.42.1.10", "02:42:0a:2a:01:0a", false, nil); err != nil {
		t.Fatal(err)
	}
	keys, _ := got["ssh_host_keys"].(map[string]any)
	if rsa, _ := keys["rsa"].(map[string]any); rsa == nil || rsa["private"] != "PRIV" {
		t.Fatalf("no RSA key in the second restore's request: %v", got["ssh_host_keys"])
	}
}

// No env, and a root-volume sandbox's env (run_env), are not sent: the env exec
// path keeps them.
func TestRestoreInitEnvOnlyForAPlainEnv(t *testing.T) {
	if b, g := restoreInitEnv("sbx_x", nil); b != nil || g != "" {
		t.Fatalf("no env: %q %q", b, g)
	}
	b, g := restoreInitEnv("sbx_x", map[string]string{"A": "1"})
	if string(b) != buildPtEnvFile(map[string]string{"A": "1"}) || g != "" {
		t.Fatalf("plain env: %q %q", b, g)
	}
}

func TestTapForwarding(t *testing.T) {
	root := t.TempDir()
	prev := sysClassNet
	sysClassNet = root
	t.Cleanup(func() { sysClassNet = prev })
	if tapForwarding("pt-clo-9") {
		t.Fatal("a TAP that is no bridge port forwards")
	}
	if err := os.MkdirAll(filepath.Join(root, "pt-clo-9", "brport"), 0o755); err != nil {
		t.Fatal(err)
	}
	for state, want := range map[string]bool{"3\n": true, "0\n": false, "4\n": false, "2\n": false} {
		if err := os.WriteFile(filepath.Join(root, "pt-clo-9", "brport", "state"), []byte(state), 0o644); err != nil {
			t.Fatal(err)
		}
		if got := tapForwarding("pt-clo-9"); got != want {
			t.Fatalf("state %q: %v", state, got)
		}
	}
}

func TestArpFromSender(t *testing.T) {
	ip := net.ParseIP("10.42.1.5").To4()
	mac, _ := net.ParseMAC("02:42:0a:2a:01:05")
	garp := arpRequestFrame(mac, ip, ip)
	if !arpFromSender(garp, ip, mac) {
		t.Fatal("the guest's announcement was not recognised")
	}
	other, _ := net.ParseMAC("02:42:00:00:00:07")
	for name, f := range map[string][]byte{
		"another MAC":      arpRequestFrame(other, ip, ip),
		"another address":  arpRequestFrame(mac, net.ParseIP("10.42.0.7").To4(), ip),
		"the host's probe": arpRequestFrame(mac, net.ParseIP(hostGwIP).To4(), ip),
		"short":            garp[:30],
	} {
		if arpFromSender(f, ip, mac) {
			t.Fatalf("%s taken for the announcement", name)
		}
	}
	notARP := append([]byte(nil), garp...)
	notARP[13] = 0x00 // IPv4
	if arpFromSender(notARP, ip, mac) {
		t.Fatal("an IPv4 frame taken for the announcement")
	}
}

// The one-trip verify passes on the guest's announcement, without waiting for a
// dial the guest has not answered yet. On main the fast verify has no such input
// and waits for its dial and probes.
func TestFastVerifyPassesOnTheGuestsAnnouncement(t *testing.T) {
	g := &arpGuest{start: time.Now(), landAt: 0, kernelEvery: 600 * time.Millisecond, dialTimeout: 800 * time.Millisecond}
	stubFastVerify(t, g, "")
	seen := make(chan struct{})
	time.AfterFunc(5*time.Millisecond, func() { close(seen) })
	vr, err := verifyGuestOnIPFastOpts("sbx_garp", "pt-clo-1", "10.42.1.2", "02:42:00:00:01:02", false, 2*time.Second, fastVerifyOpts{announced: seen, liveMAC: true})
	if err != nil {
		t.Fatal(err)
	}
	if vr.how != "garp" || time.Since(g.start) > 300*time.Millisecond {
		t.Fatalf("passed by %q after %v", vr.how, time.Since(g.start))
	}
	// Seen before the verify starts (the guest announced while its TAP was off
	// the bridge): no dial at all, once the port forwards.
	vr, err = verifyGuestOnIPFastOpts("sbx_garp", "pt-clo-1", "10.42.1.2", "02:42:00:00:01:02", false, 2*time.Second,
		fastVerifyOpts{announced: seen, portReady: func() bool { return true }})
	if err != nil || vr.how != "garp" || vr.dials != 0 {
		t.Fatalf("how=%q dials=%d err=%v", vr.how, vr.dials, err)
	}
	// A port that does not forward: the announcement proves nothing about the
	// bridge, and the verify still needs the guest's answer through it.
	g2 := &arpGuest{start: time.Now(), landAt: 30 * time.Millisecond, kernelEvery: 600 * time.Millisecond, dialTimeout: 800 * time.Millisecond}
	stubFastVerify(t, g2, "")
	vr, err = verifyGuestOnIPFastOpts("sbx_garp", "pt-clo-1", "10.42.1.2", "02:42:00:00:01:02", false, 2*time.Second,
		fastVerifyOpts{announced: seen, portReady: func() bool { return false }})
	if err != nil || vr.how != "dial" {
		t.Fatalf("a blocked port passed by %q (err %v)", vr.how, err)
	}
	// A port that forwards a moment after the announcement: the next probe sees it.
	g3 := &arpGuest{start: time.Now(), landAt: 0, kernelEvery: time.Hour, dialTimeout: 800 * time.Millisecond}
	stubFastVerify(t, g3, "")
	readyAt := time.Now().Add(20 * time.Millisecond)
	vr, err = verifyGuestOnIPFastOpts("sbx_garp", "pt-clo-1", "10.42.1.2", "02:42:00:00:01:02", false, 2*time.Second,
		fastVerifyOpts{announced: seen, portReady: func() bool { return time.Now().After(readyAt) }})
	if err != nil || vr.how != "garp" || time.Since(g3.start) > 300*time.Millisecond {
		t.Fatalf("a port that forwards later: how=%q after %v err %v", vr.how, time.Since(g3.start), err)
	}
}

// Its re-sends ask for the live move: a re-send of the bouncing kind would take
// the link down under a guest that moved without it.
func TestOneTripVerifyResendsAskForTheLiveMove(t *testing.T) {
	g := &arpGuest{start: time.Now(), landAt: 0, kernelEvery: time.Hour, dialTimeout: 20 * time.Millisecond}
	bounced := stubFastVerify(t, g, "")
	live := 0
	prev := verifyResendLive
	verifyResendLive = func(string, string, string, bool) { live++ }
	t.Cleanup(func() { verifyResendLive = prev })
	_, err := verifyGuestOnIPFastOpts("sbx_live", "pt-clo-1", "10.42.1.2", "02:42:00:00:01:02", false, 500*time.Millisecond, fastVerifyOpts{liveMAC: true})
	if err == nil {
		t.Fatal("a guest that never takes its address passed")
	}
	if live == 0 || *bounced != 0 {
		t.Fatalf("live re-sends %d, bouncing re-sends %d", live, *bounced)
	}
}

// restoreCloneFrom's one-trip path, in order: the watch for the guest's
// announcement opens before the request; the request goes on the readiness
// dial's connection; a guest that did not confirm its reseed is refused before
// anything joins the bridge; a moved guest skips the MAC stamp, reconfigure_net,
// the settle and the baked binding, and is verified by its announcement; its env
// comes from the second answer, the env exec only when that is missing.
func TestRestoreCloneOneTripOrder(t *testing.T) {
	fn := funcBody(t, readSource(t, "snapshot.go"), "func restoreCloneFrom(")
	at := func(s string) int {
		i := strings.Index(fn, s)
		if i < 0 {
			t.Fatalf("restoreCloneFrom has no %q", s)
		}
		return i
	}
	ready := at("conn, err := dialGuestForSandboxWithPause(sandboxID, guestPort, postRestoreTimeout, guestReadyDialPause)")
	flag := at("if img.oneTrip && !restoreInitKnownOld(img) {")
	watch := at("garpWatchOpen(tapName, newIP, newMac)")
	req := at("ot, err = startRestoreInit(sandboxID, conn, img, newIP, newMac, egressRefusesIP6(egress), envVars)")
	refuse := at("return \"\", fmt.Errorf(\"clone hygiene: CRNG reseed refused, not serving a clone of a shared memory image: %w\", err)")
	old := at("finishHygiene, nativeAgent, err = startCloneHygiene(sandboxID, hygieneSharedImage)")
	gate := at("if !moved {\n\t\tif !(img.fastNet && nativeAgent) {")
	attach := at("attachTAPBridge(tapName, binds...)")
	verify := at("fastVerifyOpts{announced: garp.Seen(), portReady: func() bool { return tapForwarding(tapName) }, liveMAC: true}")
	env := at("if ot == nil || !ot.envSent || !ot.envWritten() {")
	if !(ready < flag && flag < watch && watch < req && req < refuse && refuse < old && old < gate && gate < attach && attach < verify && verify < env) {
		t.Fatal("restoreCloneFrom's one-trip steps are out of order")
	}
	if !strings.Contains(fn, "fastNetMove := restoreNetFastVerify.Load() && !moved") {
		t.Fatal("a moved guest must not run the settle")
	}
	if !strings.Contains(fn, "ok && img.bindBaked && !moved {") {
		t.Fatal("a moved guest must not have its baked pair bound")
	}
	if !strings.Contains(fn[req:refuse], "stopVM(sandboxID)") {
		t.Fatal("a refused one-trip reseed must stop the clone")
	}
	// Off by default: only the payload's oneTrip sets it.
	if !strings.Contains(readSource(t, "main.go"), "OneTrip bool `json:\"oneTrip,omitempty\"`") {
		t.Fatal("restore_clone's payload has no oneTrip")
	}
}

// The watch sees the guest's announcement on the clone's TAP whether or not the
// TAP has joined the bridge: before the join (the guest announces during
// restore_init, while its TAP is detached) and after it (a bridge port's frames
// go to the bridge before a protocol-bound socket would see them; the watch is on
// the device's own receive path). Real kernel: root, a private network namespace.
func TestGARPWatchSeesTheAnnouncementOnAndOffTheBridge(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("needs root (a private netns, a veth pair and a bridge)")
	}
	ipBin, err := exec.LookPath("ip")
	if err != nil {
		t.Skip("needs iproute2")
	}
	runtime.LockOSThread() // never unlocked: the thread dies with the test's netns
	if err := syscall.Unshare(syscall.CLONE_NEWNET); err != nil {
		t.Skipf("unshare: %v", err)
	}
	ip := func(args ...string) {
		if out, err := exec.Command(ipBin, args...).CombinedOutput(); err != nil {
			t.Fatalf("ip %v: %v %s", args, err, out)
		}
	}
	ip("link", "add", "pt-clo-t", "type", "veth", "peer", "name", "gst0")
	ip("link", "set", "pt-clo-t", "up")
	ip("link", "set", "gst0", "up")
	// sysfs shows the namespace it was mounted in: the TAP's ifindex comes from a fake tree.
	tap, _ := net.InterfaceByName("pt-clo-t")
	gst, _ := net.InterfaceByName("gst0")
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "pt-clo-t"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "pt-clo-t", "ifindex"), []byte(strconv.Itoa(tap.Index)+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	prev := sysClassNet
	sysClassNet = root
	t.Cleanup(func() { sysClassNet = prev })
	mac, _ := net.ParseMAC("02:42:0a:2a:01:05")
	addr := net.ParseIP("10.42.1.5").To4()
	send := func() {
		fd, err := unix.Socket(unix.AF_PACKET, unix.SOCK_RAW, 0)
		if err != nil {
			t.Fatal(err)
		}
		// A packet socket's close waits for an RCU grace period: behind the send.
		defer func() { go unix.Close(fd) }()
		to := &unix.SockaddrLinklayer{Ifindex: gst.Index, Protocol: htons(unix.ETH_P_ARP), Halen: 6}
		copy(to.Addr[:6], broadcastMAC)
		if err := unix.Sendto(fd, arpRequestFrame(mac, addr, addr), 0, to); err != nil {
			t.Fatal(err)
		}
	}
	for _, bridged := range []bool{false, true} {
		if bridged {
			ip("link", "add", "pt-br-t", "type", "bridge")
			ip("link", "set", "pt-br-t", "up")
			ip("link", "set", "pt-clo-t", "master", "pt-br-t")
		}
		var took []time.Duration
		for i := 0; i < 5; i++ {
			w, err := openGARPWatch("pt-clo-t", "10.42.1.5", "02:42:0a:2a:01:05")
			if err != nil {
				t.Fatal(err)
			}
			t0 := time.Now()
			send()
			select {
			case <-w.Seen():
				took = append(took, time.Since(t0))
			case <-time.After(time.Second):
				t.Fatalf("bridged=%v: the announcement was not seen", bridged)
			}
			w.Close()
		}
		t.Logf("bridged=%v: seen %v after the send", bridged, took)
	}
}
