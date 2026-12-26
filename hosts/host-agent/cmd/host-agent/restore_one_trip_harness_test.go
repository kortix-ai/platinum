package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// TestRestoreOneTripHarness restores bursts of clones of one capture under real
// Cloud Hypervisor (nested KVM is enough) and times each restore's guest setup
// the way restoreCloneFrom does it, with this package's own functions: the old
// way (the reseed and the identity, reconfigure_net, the early settle exec, the
// bridge join, the fast verify and its settle, the env exec) against one-trip
// (restore_init on the readiness connection, the bridge join, the verify by the
// guest's ARP, the second answer). Both arms restore the same capture, whose
// in-VM agent knows both, so only the host's requests differ. It prints one
// JSON line per restore and a summary per arm and phase, like restoreClone's
// TOTAL line (ready, reseed, reconf, attach, net, env, identity_wait).
//
// Opt-in, as root, inside a network namespace holding the bridge (pt-br0,
// 10.42.0.1/16) and with the capture made by a cold boot whose agent listens on
// vsock (see the evidence's command):
//
//	sudo ip netns exec otns env PT_ONETRIP_HARNESS=<dir holding tpl/snap and tpl/rootfs.raw> \
//	  CHBIN=<cloud-hypervisor> PT_ONETRIP_N=25 PT_ONETRIP_ROUNDS=2 ./ha.test -test.run '^TestRestoreOneTripHarness$' -test.v
func TestRestoreOneTripHarness(t *testing.T) {
	base := os.Getenv("PT_ONETRIP_HARNESS")
	if base == "" || os.Geteuid() != 0 {
		t.Skip("opt-in: PT_ONETRIP_HARNESS=<dir>, as root in the harness's network namespace")
	}
	chBin := os.Getenv("CHBIN")
	n, _ := strconv.Atoi(os.Getenv("PT_ONETRIP_N"))
	rounds, _ := strconv.Atoi(os.Getenv("PT_ONETRIP_ROUNDS"))
	if n <= 0 {
		n = 25
	}
	if rounds <= 0 {
		rounds = 1
	}
	tpl := filepath.Join(base, "tpl")
	cfg, err := os.ReadFile(filepath.Join(tpl, "snap", "config.json"))
	if err != nil {
		t.Fatal(err)
	}
	var probe map[string]any
	_ = json.Unmarshal(cfg, &probe)
	bakedMac := probe["net"].([]any)[0].(map[string]any)["mac"].(string)
	restoreNetFastVerify.Store(true) // as on the Prod hosts the burst above was measured on
	t.Cleanup(func() { restoreNetFastVerify.Store(false) })
	img := cloneImage{snapDir: filepath.Join(tpl, "snap")}
	// The jails where every guest dial looks for them (dataRoot/vms/<sandbox>).
	prevRoot := dataRoot
	dataRoot = filepath.Join(base, "data")
	t.Cleanup(func() { dataRoot = prevRoot })
	all := map[string]map[string][]float64{}
	gen := 0
	for r := 0; r < rounds; r++ {
		for _, arm := range []string{"old", "one-trip"} {
			if r%2 == 1 {
				arm = map[string]string{"old": "one-trip", "one-trip": "old"}[arm]
			}
			gen++
			res := harnessBurst(t, base, chBin, cfg, bakedMac, img, arm, gen, n)
			if all[arm] == nil {
				all[arm] = map[string][]float64{}
			}
			for _, m := range res {
				for k, v := range m {
					all[arm][k] = append(all[arm][k], v)
				}
			}
		}
	}
	for _, arm := range []string{"old", "one-trip"} {
		keys := make([]string, 0, len(all[arm]))
		for k := range all[arm] {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			v := append([]float64(nil), all[arm][k]...)
			sort.Float64s(v)
			t.Logf("SUMMARY %s %s n=%d p50=%.1f p90=%.1f max=%.1f ms", arm, k, len(v), v[(len(v)-1)/2], v[(len(v)*9+9)/10-1], v[len(v)-1])
		}
	}
}

// harnessBurst restores n clones at once and runs arm's setup on each.
func harnessBurst(t *testing.T, base, chBin string, cfg []byte, bakedMac string, img cloneImage, arm string, gen, n int) []map[string]float64 {
	type clone struct {
		sid, jail, tap, ip, mac string
		cmd                     *exec.Cmd
	}
	cs := make([]*clone, n)
	for i := 0; i < n; i++ {
		c := &clone{sid: fmt.Sprintf("sbx_h%d_%02d", gen, i), tap: fmt.Sprintf("pt-h%d-%d", gen%10, i),
			ip: fmt.Sprintf("10.42.%d.%d", 100+gen, 10+i), mac: fmt.Sprintf("02:42:0a:2a:%02x:%02x", 100+gen, 10+i)}
		c.jail = filepath.Join(dataRoot, "vms", c.sid)
		if err := os.MkdirAll(filepath.Join(c.jail, "snap"), 0o755); err != nil {
			t.Fatal(err)
		}
		if out, err := exec.Command("cp", "--reflink=always", filepath.Join(base, "tpl", "rootfs.raw"), filepath.Join(c.jail, "rootfs.raw")).CombinedOutput(); err != nil {
			t.Fatalf("reflink: %v %s", err, out)
		}
		p, err := patchSnapshotConfig(cfg, bakedMac, c.mac, c.tap, filepath.Join(c.jail, "rootfs.raw"), filepath.Join(c.jail, "vsock.sock"), vmRateLimits{})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(c.jail, "snap", "config.json"), p, 0o644); err != nil {
			t.Fatal(err)
		}
		for _, f := range []string{"state.json", "memory-ranges"} {
			if err := os.Symlink(filepath.Join(img.snapDir, f), filepath.Join(c.jail, "snap", f)); err != nil {
				t.Fatal(err)
			}
		}
		for _, a := range [][]string{{"tuntap", "add", "dev", c.tap, "mode", "tap"}, {"link", "set", c.tap, "up"}} {
			if out, err := exec.Command("ip", a...).CombinedOutput(); err != nil {
				t.Fatalf("ip %v: %v %s", a, err, out)
			}
		}
		vmsMu.Lock()
		vms[c.sid] = &vmEntry{jailDir: c.jail, tapName: c.tap, ip: c.ip, mac: c.mac, cpu: 1, ramMb: 512}
		vmsMu.Unlock()
		cs[i] = c
	}
	defer func() {
		for _, c := range cs {
			if c.cmd != nil && c.cmd.Process != nil {
				_ = c.cmd.Process.Kill()
				_ = c.cmd.Wait()
			}
			_ = exec.Command("ip", "link", "del", c.tap).Run()
			vmsMu.Lock()
			delete(vms, c.sid)
			vmsMu.Unlock()
			_ = os.RemoveAll(c.jail)
		}
	}()
	env := map[string]string{"PT_HARNESS": "one-trip", "HELLO": "world"}
	out := make([]map[string]float64, n)
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i, c := range cs {
		wg.Add(1)
		go func(i int, c *clone) {
			defer wg.Done()
			<-start
			m := map[string]float64{}
			ms := func(d time.Duration) float64 { return float64(d.Microseconds()) / 1000 }
			t0 := time.Now()
			api := filepath.Join(c.jail, "api.sock")
			c.cmd = exec.Command(chBin, "-v", "--api-socket", "path="+api, "--restore", "source_url=file://"+filepath.Join(c.jail, "snap")+",memory_restore_mode=ondemand")
			logf, _ := os.Create(filepath.Join(c.jail, "ch.log"))
			c.cmd.Stdout, c.cmd.Stderr = logf, logf
			if err := c.cmd.Start(); err != nil {
				t.Errorf("%s: %v", c.sid, err)
				return
			}
			hc := &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, "unix", api)
			}}}
			for {
				req, _ := http.NewRequest("PUT", "http://ch/api/v1/vm.resume", nil)
				if resp, err := hc.Do(req); err == nil {
					resp.Body.Close()
					if resp.StatusCode/100 == 2 {
						break
					}
				}
				if time.Since(t0) > 60*time.Second {
					t.Errorf("%s: no resume", c.sid)
					return
				}
				time.Sleep(2 * time.Millisecond)
			}
			tResume := time.Now()
			m["restore"] = ms(tResume.Sub(t0))
			conn, err := dialGuestForSandboxWithPause(c.sid, guestPort, 30*time.Second, guestReadyDialPause)
			if err != nil {
				t.Errorf("%s: ready: %v", c.sid, err)
				return
			}
			tReady := time.Now()
			m["ready"] = ms(tReady.Sub(tResume))
			attach := func() {
				if out, err := exec.Command("ip", "link", "set", c.tap, "master", bridgeName).CombinedOutput(); err != nil {
					t.Errorf("%s: attach: %v %s", c.sid, err, out)
				}
			}
			var tHyg, tReconf, tAttached, tSettled, tEnv time.Time
			var finish func() hygieneOutcome
			after := func() {}
			how := ""
			if arm == "one-trip" {
				garp, _ := garpWatchOpen(c.tap, c.ip, c.mac)
				ot, err := startRestoreInit(c.sid, conn, img, c.ip, c.mac, false, env)
				if err != nil || !ot.moved {
					t.Errorf("%s: restore_init: %v (moved=%v)", c.sid, err, ot != nil && ot.moved)
					garp.Close()
					conn.Close()
					return
				}
				tHyg = time.Now()
				tReconf = tHyg
				attach()
				tAttached = time.Now()
				vr, err := verifyGuestOnIPFastOpts(c.sid, c.tap, c.ip, c.mac, false, 8*time.Second, fastVerifyOpts{announced: garp.Seen(), portReady: func() bool { return tapForwarding(c.tap) }, liveMAC: true})
				garp.Close()
				if err != nil {
					t.Errorf("%s: verify: %v", c.sid, err)
					conn.Close()
					return
				}
				how = vr.how
				tSettled = time.Now()
				if !ot.envWritten() {
					t.Errorf("%s: env not written", c.sid)
				}
				tEnv = time.Now()
				finish = ot.hygiene
				after = func() { logRestoreOneTrip(ot, vr) }
				defer conn.Close()
			} else {
				conn.Close()
				f, _, err := startCloneHygiene(c.sid, hygieneSharedImage)
				if err != nil {
					t.Errorf("%s: hygiene: %v", c.sid, err)
					return
				}
				finish = f
				tHyg = time.Now()
				cfg := withGuestIP6(map[string]any{"op": "reconfigure_net", "ip": c.ip, "mask": netmaskBits, "gateway": hostGwIP, "iface": "eth0", "mac": c.mac}, c.ip, false)
				sends, err := guestSendRetryN(c.sid, cfg, reconfigureNetBudget)
				if err != nil {
					t.Errorf("%s: reconfigure_net: %v", c.sid, err)
					return
				}
				tReconf = time.Now()
				early := startGuestNetSettleEarly(c.sid, c.ip, sends)
				attach()
				tAttached = time.Now()
				vr, err := verifyGuestOnIPFast(c.sid, c.tap, c.ip, c.mac, false, 8*time.Second)
				if err != nil {
					t.Errorf("%s: verify: %v", c.sid, err)
					return
				}
				how = vr.how + "/" + finishGuestNetSettle(c.sid, early, vr)
				tSettled = time.Now()
				if err := writeGuestEnv(c.sid, env); err != nil {
					t.Errorf("%s: env: %v", c.sid, err)
				}
				tEnv = time.Now()
			}
			tID := time.Now()
			finish()
			after()
			m["reseed"] = ms(tHyg.Sub(tReady))
			m["reconf"] = ms(tReconf.Sub(tHyg))
			m["attach"] = ms(tAttached.Sub(tReconf))
			m["net"] = ms(tSettled.Sub(tAttached))
			m["env"] = ms(tEnv.Sub(tSettled))
			m["identity_wait"] = ms(time.Since(tID))
			m["post_resume"] = ms(time.Since(tResume))
			m["total"] = ms(time.Since(t0))
			// What the guest holds afterwards, read through its own agent.
			r, _, gerr := guestExecSimple(c.sid, "cat /sys/class/net/eth0/address /sys/class/net/eth0/carrier_changes; grep -c PT_HARNESS=one-trip /etc/pt-env")
			b, _ := json.Marshal(map[string]any{"arm": arm, "sid": c.sid, "how": how, "ms": m, "guest": strings.Fields(r), "err": fmt.Sprint(gerr)})
			t.Logf("RESTORE %s", b)
			out[i] = m
		}(i, c)
	}
	close(start)
	wg.Wait()
	var got []map[string]float64
	for _, m := range out {
		if m != nil {
			got = append(got, m)
		}
	}
	return got
}

// guestExecSimple runs sh -c cmd in sid's guest and answers its stdout.
func guestExecSimple(sid, cmd string) (string, int, error) {
	conn, err := dialGuestForSandbox(sid, guestPort, 5*time.Second)
	if err != nil {
		return "", 0, err
	}
	defer conn.Close()
	if err := writeJSON(conn, guestReq{Op: "exec", Cmd: []string{"sh", "-c", cmd}}); err != nil {
		return "", 0, err
	}
	var r guestResp
	if err := readJSON(conn, &r, 10*time.Second); err != nil {
		return "", 0, err
	}
	return r.Stdout, r.ExitCode, nil
}
