package main

// Work-conserving guest network sharing (OFF by default).
//
// PT_VM_NET_MBPS (vm_ratelimit.go) gives every sandbox a fixed NIC bucket in
// CH. A runner alone on a host then downloads at that cap however idle the
// uplink is, and when many sandboxes are busy their buckets add up to far more
// than the uplink, so who gets what is decided by whatever queue fills first
// upstream, with the host's own traffic (control-plane check-ins, the tailnet)
// queued behind them.
//
// With PT_NET_FAIR_LINK_MBPS set, the host shares the link instead:
//
//   - All guests together get at most PT_NET_FAIR_GUEST_PCT (default 85) % of
//     the link in each direction. The rest is the host's: its traffic never
//     enters the qdiscs below, so it is never queued behind a guest and always
//     has that headroom. Nothing is installed on the uplink, the tailnet or
//     loopback.
//   - Each sandbox has a guaranteed floor (PT_NET_FAIR_FLOOR_MBPS, default 50)
//     and borrows whatever its neighbours leave idle, up to the guest budget
//     for downloads (guest RX) and up to its TX ceiling for uploads.
//   - Guest TX ceiling: PT_NET_FAIR_TX_MBPS, never above PT_VM_NET_MBPS when
//     that is set, and never above the guest budget. So one guest's upload
//     capacity never grows past today's per-VM cap, and all guests together
//     can now send at most the guest budget, which is below the link.
//
// Mechanism (tc, no CH change beyond the bucket size):
//
//   - guest RX: an HTB (handle 2:) as pt-br0's root qdisc. Everything the host
//     sends to a guest, routed from the uplink or from a host-local proxy,
//     leaves through pt-br0 before the bridge picks a port; a flower filter on
//     the guest MAC picks its class. One class per sandbox, fq_codel under it.
//   - guest TX: the TAP's ingress (what the guest sends) is tagged with its
//     class (skbedit priority 1:<id>) and redirected to one IFB, pt-fair-tx,
//     whose root is an HTB (handle 1:). The IFB hands each packet back to the
//     TAP's receive path after shaping, so the guest's TX is shaped whatever
//     its destination.
//   - The class id is the low 16 bits of the guest MAC, which allocIP derives
//     from the guest address: unique among live guests on a host.
//   - CH's NIC bucket is raised to the guest budget, so CH no longer caps a
//     download at PT_VM_NET_MBPS; TX is held by the TX class above.
//
// Failure is closed: if the host qdiscs cannot be installed at start the
// feature stays off (CH keeps PT_VM_NET_MBPS); if a TAP cannot be attached the
// TAP fails and so does that boot, rather than run with only CH's larger
// bucket. Turning it off (unset the flag, restart the agent) removes the host
// qdiscs once no running guest is attached; until then they stay, so attached
// guests keep their TX ceiling.

import (
	"fmt"
	"log"
	"net"
	"os"
	"os/exec"
	"strings"
	"sync"
	"sync/atomic"
)

const (
	envNetFairLinkMbps  = "PT_NET_FAIR_LINK_MBPS"
	envNetFairGuestPct  = "PT_NET_FAIR_GUEST_PCT"
	envNetFairFloorMbps = "PT_NET_FAIR_FLOOR_MBPS"
	envNetFairTxMbps    = "PT_NET_FAIR_TX_MBPS"

	fairTxDev = "pt-fair-tx" // the IFB guest TX is shaped on

	fairTxMajor = 1 // HTB handle on fairTxDev
	fairRxMajor = 2 // HTB handle on pt-br0; differs from TX so a TX tag never picks an RX class

	fairRootMinor    = 1 // the guests' class (rate = ceil = guest budget)
	fairDefaultMinor = 2 // unclassified traffic

	// The per-direction NIC flags of the split cap. Fair sharing and the split
	// cap both own the TAP's ingress filter (pref 1, matchall), and a matchall
	// filter cannot be replaced in place: with both on, every TAP attach fails
	// with EEXIST and so does every boot. So either flag being set keeps fair
	// sharing OFF, and the split cap alone applies.
	envSplitRxMbps = "PT_VM_NET_RX_MBPS"
	envSplitTxMbps = "PT_VM_NET_TX_MBPS"

	fairDefaultPct   = 85
	fairDefaultFloor = 50
	// fairQuantum is every class's DRR quantum: equal quanta give equal shares
	// of what is left above the floors.
	fairQuantum = 60000
	// fairRxFilterPref is the pref of the per-guest flower filters on pt-br0.
	fairRxFilterPref = 10
)

// fairShareCfg is the resolved configuration, all in Mb/s.
type fairShareCfg struct {
	LinkMbps  uint64
	GuestMbps uint64 // all guests together, each direction
	FloorMbps uint64 // per guest, each direction
	TxMbps    uint64 // per guest TX ceiling
}

// fairShareFromEnv returns nil when the feature is off.
func fairShareFromEnv() *fairShareCfg {
	link := vmRateEnv(envNetFairLinkMbps, vmRateMaxNetMbps)
	if link == 0 {
		return nil
	}
	for _, n := range []string{envSplitRxMbps, envSplitTxMbps} {
		if strings.TrimSpace(os.Getenv(n)) != "" {
			log.Printf("[host-agent] WARN %s is set with %s: fair sharing stays OFF (both use the TAP's ingress filter); unset %s to use it",
				envNetFairLinkMbps, n, n)
			return nil
		}
	}
	pct := vmRateEnv(envNetFairGuestPct, 100)
	if pct == 0 {
		pct = fairDefaultPct
	}
	if pct < 10 || pct > 95 {
		log.Printf("[host-agent] %s=%d outside 10..95: using %d", envNetFairGuestPct, pct, fairDefaultPct)
		pct = fairDefaultPct
	}
	c := &fairShareCfg{LinkMbps: link, GuestMbps: link * pct / 100}
	if c.GuestMbps == 0 {
		return nil
	}
	// TX ceiling: the flag, else today's per-VM cap, else the guest budget;
	// never above today's per-VM cap or the budget.
	c.TxMbps = vmRateEnv(envNetFairTxMbps, vmRateMaxNetMbps)
	if old := vmRateEnv(envVMNetMbps, vmRateMaxNetMbps); old > 0 && (c.TxMbps == 0 || c.TxMbps > old) {
		c.TxMbps = old
	}
	if c.TxMbps == 0 || c.TxMbps > c.GuestMbps {
		c.TxMbps = c.GuestMbps
	}
	c.FloorMbps = vmRateEnv(envNetFairFloorMbps, vmRateMaxNetMbps)
	if c.FloorMbps == 0 {
		c.FloorMbps = fairDefaultFloor
	}
	if c.FloorMbps > c.TxMbps {
		c.FloorMbps = c.TxMbps
	}
	return c
}

// fairActive is the config the host qdiscs were installed with; nil = off.
var fairActive atomic.Pointer[fairShareCfg]

// fairShareCHNetMbps is the NIC bucket CH gets while sharing is active: the
// guest budget, so the tc classes, not CH, decide a guest's rate. 0 = inactive.
func fairShareCHNetMbps() uint64 {
	if c := fairActive.Load(); c != nil {
		return c.GuestMbps
	}
	return 0
}

// fairClassID is the class minor for a guest MAC minted by allocIP
// (02:42:00:00:HI:LO): HI<<8|LO, which is never 0, 1 or 2.
func fairClassID(mac string) (uint16, error) {
	hw, err := net.ParseMAC(strings.TrimSpace(mac))
	if err != nil || len(hw) != 6 || hw[0] != 0x02 || hw[1] != 0x42 || hw[2] != 0 || hw[3] != 0 {
		return 0, fmt.Errorf("fair-share: MAC %q is not one allocIP minted", mac)
	}
	n := uint16(hw[4])<<8 | uint16(hw[5])
	if int(n) < ipMinNum || int(n) > ipMaxNum {
		return 0, fmt.Errorf("fair-share: MAC %q outside the guest pool", mac)
	}
	return n, nil
}

func mbit(v uint64) string { return fmt.Sprintf("%dmbit", v) }

// htbRates is an HTB class's rate, ceil and their bursts. tc's default burst
// at these rates is ~1600 bytes, smaller than one 64 KB GSO packet from a
// virtio NIC, which costs throughput; 5 ms of the rate (at least 64 KiB) is
// enough without letting a class run far ahead of its share.
func htbRates(rate, ceil uint64) string {
	b := func(mbps uint64) uint64 {
		if n := mbps * 1_000_000 / 8 / 200; n > 65536 {
			return n
		}
		return 65536
	}
	return fmt.Sprintf("rate %s ceil %s burst %d cburst %d quantum %d", mbit(rate), mbit(ceil), b(rate), b(ceil), fairQuantum)
}

// fairHostCmds builds the host qdiscs. haveTx/haveRx say whether the HTB roots
// already exist (an agent restart): they are then kept, with their per-guest
// classes, and only the shared classes are re-set to c.
func fairHostCmds(c *fairShareCfg, haveTx, haveRx bool) []string {
	var cmds []string
	add := func(dev string, major int, have bool, defCeil uint64) {
		if !have {
			cmds = append(cmds, fmt.Sprintf("qdisc replace dev %s root handle %d: htb default %d direct_qlen 1000", dev, major, fairDefaultMinor))
		}
		cmds = append(cmds,
			fmt.Sprintf("class replace dev %s parent %d: classid %d:%d htb %s", dev, major, major, fairRootMinor, htbRates(c.GuestMbps, c.GuestMbps)),
			fmt.Sprintf("class replace dev %s parent %d:%d classid %d:%d htb %s", dev, major, fairRootMinor, major, fairDefaultMinor, htbRates(c.FloorMbps, defCeil)),
			fmt.Sprintf("qdisc replace dev %s parent %d:%d fq_codel", dev, major, fairDefaultMinor),
		)
	}
	// TX default class: only a packet with a stale tag lands here; held to the floor.
	add(fairTxDev, fairTxMajor, haveTx, c.FloorMbps)
	// RX default class: host traffic to a guest with no class of its own (one
	// that booted before sharing was turned on), broadcasts, ARP.
	add(bridgeName, fairRxMajor, haveRx, c.GuestMbps)
	return cmds
}

// fairTapCmds attaches one guest: its two classes, its RX filter, and its
// TAP's ingress redirect, in that order (fairAttach drops the last two for a
// TAP that already redirects). Every line is a replace, but the last is not
// idempotent: a matchall filter that exists cannot be replaced (EEXIST).
func fairTapCmds(c *fairShareCfg, tap, mac string, id uint16) []string {
	return []string{
		fmt.Sprintf("class replace dev %s parent %d:%d classid %d:%x htb %s", fairTxDev, fairTxMajor, fairRootMinor, fairTxMajor, id, htbRates(c.FloorMbps, c.TxMbps)),
		fmt.Sprintf("qdisc replace dev %s parent %d:%x fq_codel", fairTxDev, fairTxMajor, id),
		fmt.Sprintf("class replace dev %s parent %d:%d classid %d:%x htb %s", bridgeName, fairRxMajor, fairRootMinor, fairRxMajor, id, htbRates(c.FloorMbps, c.GuestMbps)),
		fmt.Sprintf("qdisc replace dev %s parent %d:%x fq_codel", bridgeName, fairRxMajor, id),
		fmt.Sprintf("filter replace dev %s parent %d: protocol all pref %d handle 0x%x flower dst_mac %s classid %d:%x", bridgeName, fairRxMajor, fairRxFilterPref, id, strings.ToLower(mac), fairRxMajor, id),
		fmt.Sprintf("qdisc replace dev %s clsact", tap),
		fmt.Sprintf("filter replace dev %s ingress pref 1 handle 1 matchall action skbedit priority %d:%x pipe action mirred egress redirect dev %s", tap, fairTxMajor, id, fairTxDev),
	}
}

// fairUntapCmds drops a guest's RX filter and both classes (their fq_codel
// goes with them). The TAP's own filter went with the TAP.
func fairUntapCmds(id uint16) []string {
	return []string{
		fmt.Sprintf("filter del dev %s parent %d: protocol all pref %d handle 0x%x flower", bridgeName, fairRxMajor, fairRxFilterPref, id),
		fmt.Sprintf("class del dev %s classid %d:%x", bridgeName, fairRxMajor, id),
		fmt.Sprintf("class del dev %s classid %d:%x", fairTxDev, fairTxMajor, id),
	}
}

// tcRun runs tc commands, in order, in one process; it stops at the first
// failure. A var for tests.
var tcRun = func(lines []string) ([]byte, error) {
	cmd := exec.Command("tc", "-batch", "-")
	cmd.Stdin = strings.NewReader(strings.Join(lines, "\n") + "\n")
	return cmd.CombinedOutput()
}

// tcShow returns `tc <args>` output ("" on error). A var for tests.
var tcShow = func(args ...string) string {
	out, _ := exec.Command("tc", args...).CombinedOutput()
	return string(out)
}

var (
	fairMu   sync.Mutex
	fairTaps = map[string]uint16{} // TAP -> class id, for teardown
)

// fairShareAttachTap shapes a new TAP. A no-op while sharing is off.
func fairShareAttachTap(tap, mac string) error { return fairAttach(tap, mac, false) }

// fairTapRedirects reports whether a TAP's ingress already redirects into the
// IFB (a guest recovered after an agent restart). A var for tests.
var fairTapRedirects = func(tap string) bool {
	return strings.Contains(tcShow("filter", "show", "dev", tap, "ingress"), fairTxDev)
}

// fairAttach is fairShareAttachTap. recovered is a TAP an earlier agent run may
// already have attached: a matchall filter cannot be replaced in place (tc
// says EEXIST), so its existing redirect is kept and only the classes and the
// RX filter are re-set. A fresh TAP (createTapLink, setupTAPDetached) never has
// one. fairMu is held across tc so a detach of the same class id (a guest
// address reused before the old TAP's teardown) cannot delete the classes
// between this tc run and the bookkeeping below.
func fairAttach(tap, mac string, recovered bool) error {
	c := fairActive.Load()
	if c == nil {
		return nil
	}
	id, err := fairClassID(mac)
	if err != nil {
		return err
	}
	cmds := fairTapCmds(c, tap, mac, id)
	if recovered && fairTapRedirects(tap) {
		cmds = cmds[:len(cmds)-2] // the TAP's clsact and redirect are there
	}
	fairMu.Lock()
	defer fairMu.Unlock()
	if out, err := tcRun(cmds); err != nil {
		return fmt.Errorf("fair-share: attach %s: %w: %s", tap, err, strings.TrimSpace(string(out)))
	}
	fairTaps[tap] = id
	return nil
}

// fairShareDetachTap drops a torn-down TAP's classes, unless another live TAP
// holds the same id (a guest address reused before the old TAP's teardown).
// An entry whose link is gone (the orphan-TAP reaper deletes links without
// teardownTAP) does not count as live, and is dropped here.
func fairShareDetachTap(tap string) {
	fairMu.Lock()
	defer fairMu.Unlock()
	id, ok := fairTaps[tap]
	delete(fairTaps, tap)
	if !ok || fairActive.Load() == nil {
		return
	}
	for other, oid := range fairTaps {
		if oid != id {
			continue
		}
		if !fairLinkExists(other) { // reaped without teardownTAP
			delete(fairTaps, other)
			continue
		}
		return
	}
	// Under fairMu, like attach, so a new TAP on this id cannot attach between
	// the check above and the delete.
	tcRun(fairUntapCmds(id)) // best effort: a leaked class carries no traffic
}

// fairLinkExists is linkExists, a var for tests.
var fairLinkExists = linkExists

// fairShareStartup installs (or, after a restart, keeps and re-sets) the host
// qdiscs and attaches every recovered guest. Called once, after
// recoverRunningVMs and before the poll loop starts any VM.
func fairShareStartup() {
	c := fairShareFromEnv()
	if c == nil {
		fairShareOffCleanup()
		return
	}
	if err := fairShareInstallHost(c); err != nil {
		log.Printf("[host-agent] WARN fair-share: %v: sharing stays OFF, guests keep %s", err, envVMNetMbps)
		return
	}
	fairActive.Store(c)
	log.Printf("[host-agent] fair-share ON: link %d Mb/s, guests %d Mb/s together each way, floor %d Mb/s, TX ceiling %d Mb/s per guest; CH NIC bucket %d Mb/s",
		c.LinkMbps, c.GuestMbps, c.FloorMbps, c.TxMbps, c.GuestMbps)
	type tm struct{ tap, mac string }
	var live []tm
	vmsMu.Lock()
	for _, v := range vms {
		if v != nil && v.tapName != "" && v.mac != "" {
			live = append(live, tm{v.tapName, v.mac})
		}
	}
	vmsMu.Unlock()
	for _, t := range live {
		if !linkExists(t.tap) {
			continue
		}
		if err := fairAttach(t.tap, t.mac, true); err != nil {
			log.Printf("[host-agent] WARN fair-share: recovered %s: %v", t.tap, err)
		}
	}
}

func fairShareInstallHost(c *fairShareCfg) error {
	if !linkExists(bridgeName) {
		return fmt.Errorf("%s missing", bridgeName)
	}
	if !linkExists(fairTxDev) {
		if out, err := exec.Command("ip", "link", "add", fairTxDev, "type", "ifb").CombinedOutput(); err != nil {
			return fmt.Errorf("ip link add %s type ifb: %w: %s", fairTxDev, err, strings.TrimSpace(string(out)))
		}
	}
	if out, err := exec.Command("ip", "link", "set", fairTxDev, "up").CombinedOutput(); err != nil {
		return fmt.Errorf("ip link set %s up: %w: %s", fairTxDev, err, strings.TrimSpace(string(out)))
	}
	haveTx := strings.Contains(tcShow("qdisc", "show", "dev", fairTxDev, "root"), fmt.Sprintf("htb %d:", fairTxMajor))
	haveRx := strings.Contains(tcShow("qdisc", "show", "dev", bridgeName, "root"), fmt.Sprintf("htb %d:", fairRxMajor))
	if out, err := tcRun(fairHostCmds(c, haveTx, haveRx)); err != nil {
		return fmt.Errorf("host qdiscs: %w: %s", err, strings.TrimSpace(string(out)))
	}
	return nil
}

// fairShareOffCleanup removes what an earlier ON run left, once no TAP still
// redirects into the IFB. While one does, everything stays: removing the IFB
// would black-hole that guest's TX, and removing only its filter would lift
// its TX ceiling.
func fairShareOffCleanup() {
	if !linkExists(fairTxDev) {
		return
	}
	ents, _ := os.ReadDir(netClassDir)
	for _, e := range ents {
		n := e.Name()
		// Every guest TAP: boots and resumes (pt-tap-), clone restores
		// (pt-clo-) and forks (pt-fork-). Missing one would delete the IFB
		// under a guest still redirecting into it and black-hole its TX.
		if !strings.HasPrefix(n, "pt-tap-") && !strings.HasPrefix(n, "pt-clo-") && !strings.HasPrefix(n, "pt-fork-") {
			continue
		}
		if strings.Contains(tcShow("filter", "show", "dev", n, "ingress"), fairTxDev) {
			log.Printf("[host-agent] fair-share is OFF but %s still redirects to %s: leaving the host qdiscs until it is gone (next agent start)", n, fairTxDev)
			return
		}
	}
	if strings.Contains(tcShow("qdisc", "show", "dev", bridgeName, "root"), fmt.Sprintf("htb %d:", fairRxMajor)) {
		exec.Command("tc", "qdisc", "del", "dev", bridgeName, "root").Run()
	}
	exec.Command("ip", "link", "del", fairTxDev).Run()
	log.Printf("[host-agent] fair-share OFF: removed the host qdiscs an earlier run left")
}
