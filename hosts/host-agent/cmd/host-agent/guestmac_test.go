package main

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

// The MAC is the only piece of a guest's addressing that travels inside the
// snapshot, so it is the only one a restored VM still carries. network.go mints
// it as 02:42:00:00:HI:LO and says why: "that mac↔ip is recoverable on snapshot
// restore". guestMACToIP is that recovery, and these are the two addresses it
// had to produce.
func TestGuestMACToIPDecodesTheAddressesProdLeftUnresolved(t *testing.T) {
	// Read off prod node-4 on 2026-08-17 from the snap/config.json of the two
	// live warm forks the scan could not resolve. The expected IPs are the
	// control plane's internal_ip for those same two sandboxes, so this pins the
	// decode against an independent source of truth rather than against itself.
	for _, c := range []struct{ mac, ip, sandbox string }{
		{"02:42:00:00:01:d2", "10.42.1.210", "sbx_01KZJGZ3WH8ETBBW2AS625E4JS"},
		{"02:42:00:00:01:d3", "10.42.1.211", "sbx_01KZJGZ7SQWNWT7C357TRNW2YQ"},
	} {
		if got := guestMACToIP(c.mac); got != c.ip {
			t.Errorf("%s (%s): got %q, want %q", c.mac, c.sandbox, got, c.ip)
		}
	}
}

// allocIP is the only minter of these MACs, so round-tripping its output is the
// real contract: anything it can hand out, this must decode.
func TestGuestMACToIPRoundTripsEveryAllocation(t *testing.T) {
	root := t.TempDir()
	withPool(t, root)
	for i := 0; i < 600; i++ {
		_, ip, mac, err := allocIP()
		if err != nil {
			t.Fatalf("allocIP: %v", err)
		}
		if got := guestMACToIP(mac); got != ip {
			t.Fatalf("allocIP minted mac=%s for ip=%s but it decoded to %q", mac, ip, got)
		}
	}
}

// A wrong answer here reserves an address no VM holds, which silently shrinks
// the pool — strictly worse than returning nothing, because the caller already
// has fallbacks for nothing.
func TestGuestMACToIPRefusesAnythingItDidNotMint(t *testing.T) {
	for _, mac := range []string{
		"",                     // absent
		"not-a-mac",            // malformed
		"52:54:00:12:34:56",    // a foreign NIC (QEMU's OUI), not ours
		"02:42:00:01:01:d2",    // right prefix start, wrong 4th octet
		"02:42:00:00:01:00",    // .0 — network address, allocIP skips it
		"02:42:00:00:01:ff",    // .255 — broadcast, allocIP skips it
		"02:42:00:00:00:01",    // 10.42.0.1 — the host gateway, not a pool address
		"02:42:00:00:01",       // too short
		"02:42:00:00:01:d2:99", // too long
	} {
		if got := guestMACToIP(mac); got != "" {
			t.Errorf("guestMACToIP(%q) = %q, want \"\" — it must never guess", mac, got)
		}
	}
}

// The restore source dir is read off the hypervisor's own argv, which is the
// only reason this works for a VM whose kernel command line is gone. All three
// restore sites build the value the same way; these are their exact shapes.
func TestChRestoreSourceDirHandlesEveryRestoreSite(t *testing.T) {
	for _, c := range []struct{ name, arg, want string }{
		{
			// snapshot.go — restore, no options
			"bare", "source_url=file:///var/platinum/data/vms/sbx_a/snap",
			"/var/platinum/data/vms/sbx_a/snap",
		},
		{
			// snapshot.go — warm-fork clone. This is the prod node-4 argv verbatim.
			"clone", "source_url=file:///var/platinum/data/vms/sbx_01KZJGZ3WH8ETBBW2AS625E4JS/snap,memory_restore_mode=ondemand",
			"/var/platinum/data/vms/sbx_01KZJGZ3WH8ETBBW2AS625E4JS/snap",
		},
		{
			// pause.go — stop-snap resume
			"resume", "source_url=file:///var/platinum/data/vms/sbx_b/stop-snap,resume=true,memory_restore_mode=ondemand",
			"/var/platinum/data/vms/sbx_b/stop-snap",
		},
	} {
		got := chRestoreSourceDir([]string{"/usr/local/bin/cloud-hypervisor", "--api-socket", "/x/api.sock", "--restore", c.arg, "--seccomp", "true"})
		if got != c.want {
			t.Errorf("%s: got %q, want %q", c.name, got, c.want)
		}
	}
	// A cold boot has no --restore at all, and a dangling --restore must not
	// index past the end of argv.
	if got := chRestoreSourceDir([]string{"/usr/local/bin/cloud-hypervisor", "--cmdline", "pt_ip=10.42.1.7"}); got != "" {
		t.Errorf("cold boot: got %q, want \"\"", got)
	}
	if got := chRestoreSourceDir([]string{"/usr/local/bin/cloud-hypervisor", "--restore"}); got != "" {
		t.Errorf("truncated argv: got %q, want \"\"", got)
	}
}

// setGuestMACScript on a fake guest root, with an `ip` that records each call
// and what eth0's accept_dad read at that moment. The bounce re-adds the IPv6
// link-local address; with DAD on it stays tentative for 1-2 s and its later
// flag change reached a Chromium the restore had already started, which failed
// navigations with net::ERR_NETWORK_CHANGED (10 of 90 first navigations of
// bare Dev browsers, 2026-12-04). So DAD must be off before the link goes down.
func TestSetGuestMACTurnsDADOffBeforeTheLinkBounce(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	run := func(t *testing.T, cur, want string) (calls []string, dad, out string) {
		root, bin := t.TempDir(), t.TempDir()
		write := func(p, s string, mode os.FileMode) {
			if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(p, []byte(s), mode); err != nil {
				t.Fatal(err)
			}
		}
		addr := filepath.Join(root, "sys/class/net/eth0/address")
		dadFile := filepath.Join(root, "proc/sys/net/ipv6/conf/eth0/accept_dad")
		log := filepath.Join(root, "ip.log")
		write(addr, cur+"\n", 0o644)
		write(dadFile, "1\n", 0o644) // the kernel's default for an interface
		// The fake ip: logs its argv with accept_dad as it reads then, and applies an address change.
		write(filepath.Join(bin, "ip"), `#!/bin/sh
echo "$* dad=$(cat "$PT_SETMAC_ROOT/proc/sys/net/ipv6/conf/eth0/accept_dad")" >>"$PT_SETMAC_ROOT/ip.log"
[ "$3 $4" = "eth0 address" ] && echo "$5" >"$PT_SETMAC_ROOT/sys/class/net/eth0/address"
[ "$3 $4" = "eth0 up" ] && echo up >"$PT_SETMAC_ROOT/sys/class/net/eth0/operstate"
exit 0
`, 0o755)
		cmd := exec.Command("sh", "-c", setGuestMACScript(want))
		cmd.Env = append(os.Environ(), "PT_SETMAC_ROOT="+root, "PATH="+bin+":"+os.Getenv("PATH"))
		b, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("script: %v\n%s", err, b)
		}
		l, _ := os.ReadFile(log)
		d, _ := os.ReadFile(dadFile)
		return strings.Split(strings.TrimSpace(string(l)), "\n"), strings.TrimSpace(string(d)), string(b)
	}

	t.Run("a clone on the template's MAC gets the new one with DAD already off", func(t *testing.T) {
		calls, dad, out := run(t, "02:42:00:00:00:07", "02:42:00:00:32:af")
		want := []string{
			"link set eth0 down dad=0",
			"link set eth0 address 02:42:00:00:32:af dad=0",
			"link set eth0 up dad=0",
		}
		if strings.Join(calls, "|") != strings.Join(want, "|") {
			t.Errorf("ip calls:\n%s\nwant:\n%s", strings.Join(calls, "\n"), strings.Join(want, "\n"))
		}
		if dad != "0" || out != "02:42:00:00:32:af" {
			t.Errorf("accept_dad %q, reported MAC %q", dad, out)
		}
	})

	t.Run("a guest already on its MAC is not bounced", func(t *testing.T) {
		calls, _, out := run(t, "02:42:00:00:32:af", "02:42:00:00:32:af")
		if len(calls) != 1 || calls[0] != "" || out != "02:42:00:00:32:af" {
			t.Errorf("ip calls %q, reported MAC %q", calls, out)
		}
	})
}

// fakeLinkGuest is a guest root whose fake `ip` behaves like the kernel around a
// MAC restamp: link down drops eth0's link-local IPv6 address and operstate, and
// link up brings both back only `carrier` later, from the background, the way
// the kernel creates the link-local address when the link's carrier comes up.
func fakeLinkGuest(t *testing.T, ipv6 bool, carrier string) (root, bin string) {
	t.Helper()
	root, bin = t.TempDir(), t.TempDir()
	write := func(p, s string, mode os.FileMode) {
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(s), mode); err != nil {
			t.Fatal(err)
		}
	}
	const ll = "fe8000000000000000420afffe000007 02 40 20 80     eth0\n"
	write(filepath.Join(root, "sys/class/net/eth0/address"), "02:42:00:00:00:07\n", 0o644)
	write(filepath.Join(root, "sys/class/net/eth0/operstate"), "up\n", 0o644)
	write(filepath.Join(root, "proc/sys/net/ipv6/conf/eth0/accept_dad"), "1\n", 0o644)
	if ipv6 {
		write(filepath.Join(root, "proc/sys/net/ipv6/conf/eth0/disable_ipv6"), "0\n", 0o644)
		write(filepath.Join(root, "proc/net/if_inet6"), "00000000000000000000000000000001 01 80 10 80       lo\n"+ll, 0o644)
	}
	write(filepath.Join(bin, "ip"), `#!/bin/sh
R="$PT_SETMAC_ROOT"
case "$3 $4" in
"eth0 down") echo down >"$R/sys/class/net/eth0/operstate"
  [ -f "$R/proc/net/if_inet6" ] && grep -v ' eth0$' "$R/proc/net/if_inet6" >"$R/x" ; [ -f "$R/x" ] && mv "$R/x" "$R/proc/net/if_inet6" ;;
"eth0 address") echo "$5" >"$R/sys/class/net/eth0/address" ;;
"eth0 up") ( [ "$PT_FAKE_CARRIER" = never ] && exit 0; sleep "$PT_FAKE_CARRIER"; echo up >"$R/sys/class/net/eth0/operstate"
  [ -f "$R/proc/net/if_inet6" ] && printf '%s' "$PT_FAKE_LL" >>"$R/proc/net/if_inet6" ) </dev/null >/dev/null 2>&1 & ;;
esac
exit 0
`, 0o755)
	t.Setenv("PT_FAKE_LL", ll)
	t.Setenv("PT_FAKE_CARRIER", carrier)
	return root, bin
}

// The restore's MAC restamp must not hand the guest out before its link has
// settled: on return, eth0 is up and already holds its link-local address. On
// main the script returned as soon as `ip link set eth0 up` did, and the address
// arrived later, while the restored Chromium was already navigating (prod
// 2026-12-09: after the create returned in 5 of 7 fresh browsers).
func TestSetGuestMACWaitsForTheLinkLocalAddress(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	run := func(t *testing.T, root, bin string) (string, time.Duration) {
		cmd := exec.Command("sh", "-c", setGuestMACScript("02:42:00:00:32:af"))
		cmd.Env = append(os.Environ(), "PT_SETMAC_ROOT="+root, "PATH="+bin+":"+os.Getenv("PATH"))
		t0 := time.Now()
		b, err := cmd.Output()
		if err != nil {
			t.Fatalf("script: %v\n%s", err, b)
		}
		return string(b), time.Since(t0)
	}
	read := func(root, rel string) string {
		b, _ := os.ReadFile(filepath.Join(root, rel))
		return string(b)
	}

	t.Run("it returns only once eth0 is up and holds its link-local address", func(t *testing.T) {
		root, bin := fakeLinkGuest(t, true, "0.3")
		out, took := run(t, root, bin)
		if out != "02:42:00:00:32:af" {
			t.Fatalf("reported MAC %q", out)
		}
		if strings.TrimSpace(read(root, "sys/class/net/eth0/operstate")) != "up" {
			t.Errorf("returned with eth0 not up yet (after %v)", took)
		}
		if !strings.Contains(read(root, "proc/net/if_inet6"), "fe80") {
			t.Errorf("returned before the link-local address existed (after %v): the restored guest would see it appear later", took)
		}
	})

	t.Run("a link that never settles holds the restore at most 1.5 s", func(t *testing.T) {
		root, bin := fakeLinkGuest(t, true, "never")
		out, took := run(t, root, bin)
		if out != "02:42:00:00:32:af" {
			t.Fatalf("reported MAC %q", out)
		}
		// 60 steps of 25 ms plus a fork of sleep each: well under 5 s even on a loaded runner.
		if took > 5*time.Second {
			t.Errorf("waited %v for a link that never came up", took)
		}
	})

	t.Run("a guest without IPv6 waits only for the link", func(t *testing.T) {
		root, bin := fakeLinkGuest(t, false, "0.1")
		_, took := run(t, root, bin)
		if strings.TrimSpace(read(root, "sys/class/net/eth0/operstate")) != "up" {
			t.Errorf("returned with eth0 not up yet (after %v)", took)
		}
		if took > time.Second {
			t.Errorf("a guest without IPv6 waited %v", took)
		}
	})
}

// The settle loop needs nothing but the shell: an image without cat or grep (or
// sleep) must not be held to the 1.5 s bound for a missing tool.
func TestGuestLinkSettleLoopNeedsNoTools(t *testing.T) {
	sh, err := exec.LookPath("sh")
	if err != nil {
		t.Skip("no sh")
	}
	run := func(t *testing.T, root string) (string, time.Duration) {
		cmd := exec.Command(sh, "-c", "R="+root+"; "+guestLinkSettleLoop+`; echo "$i"`)
		cmd.Env = []string{"PATH=" + t.TempDir()} // an empty PATH: no cat, grep or sleep
		t0 := time.Now()
		b, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("loop: %v\n%s", err, b)
		}
		return strings.TrimSpace(string(b)), time.Since(t0)
	}
	put := func(t *testing.T, p, s string) {
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(s), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	t.Run("settled: up with its link-local address", func(t *testing.T) {
		root := t.TempDir()
		put(t, filepath.Join(root, "sys/class/net/eth0/operstate"), "up\n")
		put(t, filepath.Join(root, "proc/sys/net/ipv6/conf/eth0/disable_ipv6"), "0\n")
		put(t, filepath.Join(root, "proc/net/if_inet6"), "00000000000000000000000000000001 01 80 10 80       lo\n"+
			"fd1117ec184c0000000000000a2a0105 02 40 00 80     eth0\n"+
			"fe8000000000000000420afffe000105 02 40 20 80     eth0\n")
		if out, took := run(t, root); out != "0" || took > time.Second {
			t.Errorf("waited %s steps (%v) on a settled link", out, took)
		}
	})
	t.Run("no IPv6 on the guest: up is settled", func(t *testing.T) {
		root := t.TempDir()
		put(t, filepath.Join(root, "sys/class/net/eth0/operstate"), "unknown\n")
		if out, _ := run(t, root); out != "0" {
			t.Errorf("waited %s steps with no IPv6", out)
		}
	})
	t.Run("a global address alone is not the link-local one", func(t *testing.T) {
		root := t.TempDir()
		put(t, filepath.Join(root, "sys/class/net/eth0/operstate"), "up\n")
		put(t, filepath.Join(root, "proc/sys/net/ipv6/conf/eth0/disable_ipv6"), "0\n")
		put(t, filepath.Join(root, "proc/net/if_inet6"), "fd1117ec184c0000000000000a2a0105 02 40 00 80     eth0\n"+
			"fe8000000000000000420afffe000999 03 40 20 80    veth0\n")
		if out, took := run(t, root); out != "60" || took > 2*time.Second {
			t.Errorf("want the bound (60 steps, here with no sleep), got %s in %v", out, took)
		}
	})
}

// A link that the kernel's link-watch has deferred settles the moment the loop
// reads eth0's carrier file: the guest kernel's sysfs carrier read processes the
// device's pending link event on the spot (linkwatch_sync_dev). The fake carrier
// is a FIFO, and reading it is the only thing that brings operstate up and adds
// the link-local address, as on a guest whose deferred event is still up to 1 s
// away. On main the loop never read it and waited out its 1.5 s bound: prod
// 2026-12-10, 34-40 steps in 55-95% of the restores of some images on every host.
func TestGuestLinkSettleLoopSyncsTheDeferredLinkEvent(t *testing.T) {
	sh, err := exec.LookPath("sh")
	if err != nil {
		t.Skip("no sh")
	}
	root := t.TempDir()
	put := func(rel, s string) {
		p := filepath.Join(root, rel)
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(s), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	// The state a restamped clone is in while link-watch holds the up event back.
	put("sys/class/net/eth0/operstate", "down\n")
	put("proc/sys/net/ipv6/conf/eth0/disable_ipv6", "0\n")
	put("proc/net/if_inet6", "00000000000000000000000000000001 01 80 10 80       lo\n")
	carrier := filepath.Join(root, "sys/class/net/eth0/carrier")
	if err := syscall.Mkfifo(carrier, 0o644); err != nil {
		t.Skipf("mkfifo: %v", err)
	}
	// The kernel's half: the first read of the carrier processes the pending event
	// (operstate up, the link-local address added) before it answers. Each file is
	// replaced whole (a rename), so the loop never reads one half-written.
	swap := func(rel, s string) {
		p := filepath.Join(root, rel)
		if err := os.WriteFile(p+".new", []byte(s), 0o644); err == nil {
			_ = os.Rename(p+".new", p)
		}
	}
	stop := make(chan struct{})
	t.Cleanup(func() { close(stop) })
	go func() {
		synced := false
		for {
			select {
			case <-stop:
				return
			default:
			}
			// Opens only while a reader is opening the carrier file.
			f, err := os.OpenFile(carrier, os.O_WRONLY|syscall.O_NONBLOCK, 0)
			if err != nil {
				time.Sleep(time.Millisecond)
				continue
			}
			if !synced {
				swap("sys/class/net/eth0/operstate", "up\n")
				swap("proc/net/if_inet6", "00000000000000000000000000000001 01 80 10 80       lo\n"+
					"fe8000000000000000420afffe000105 02 40 20 80     eth0\n")
				synced = true
			}
			_, _ = f.WriteString("1\n")
			_ = f.Close()
		}
	}()
	// Bounded: a shell left blocked opening the FIFO is killed, not left to the package timeout.
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, sh, "-c", "R="+root+"; "+guestLinkSettleLoop+`; echo "$i"`)
	t0 := time.Now()
	b, err := cmd.CombinedOutput()
	took := time.Since(t0)
	if err != nil {
		t.Fatalf("loop: %v after %v\n%s", err, took, b)
	}
	if out := strings.TrimSpace(string(b)); out != "0" {
		t.Errorf("waited %s steps (%v) for a link the carrier read would have settled at once", out, took)
	}
}

// Every restore path hands a sandbox out only after its link has settled: the
// IPv4 verify can pass before the guest's link-local address exists, and with
// restoreFastNet setGuestMAC (and its own wait) is skipped. On main nothing waited.
func TestEveryRestoreVerifyIsFollowedByTheSettleWait(t *testing.T) {
	b, err := os.ReadFile("snapshot.go")
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(string(b), "\n")
	n := 0
	for i, l := range lines {
		t2 := strings.TrimLeft(l, "\t")
		if !strings.HasPrefix(t2, "if err := verifyGuestOnIP(") && !strings.HasPrefix(t2, "if verr := verifyGuestOnIP(") {
			continue
		}
		n++
		indent := l[:len(l)-len(t2)]
		j := i + 1
		for j < len(lines) && lines[j] != indent+"}" {
			j++
		}
		k := j + 1
		for k < len(lines) && strings.TrimSpace(lines[k]) == "" {
			k++
		}
		if k >= len(lines) || strings.TrimSpace(lines[k]) != "waitGuestNetSettled(sandboxID)" {
			next := ""
			if k < len(lines) {
				next = strings.TrimSpace(lines[k])
			}
			t.Errorf("snapshot.go:%d: the restore verify is followed by %q, not waitGuestNetSettled(sandboxID)", i+1, firstLine(next))
		}
	}
	if n != 2 {
		t.Fatalf("found %d restore verifies, want 2 (restoreVM's clone path and restoreClone)", n)
	}
}

func firstLine(s string) string {
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		return s[:i]
	}
	return s
}
