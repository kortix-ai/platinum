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
// Floors are admitted, not promised blindly: the floors of all guests plus the
// default class never add up to more than the guest budget, in either
// direction. Once budget/floor - 1 guests are attached, every floor is lowered
// to an equal share of the budget (and that is logged), and raised back as
// guests leave. A guest that would get less than 1 Mb/s is refused, and so is
// its boot.
//
// Failure is closed: if the host qdiscs cannot be installed at start the
// feature stays off (CH keeps PT_VM_NET_MBPS); if a TAP cannot be attached the
// TAP fails and so does that boot, rather than run with only CH's larger
// bucket, and whatever part of the attach did apply is undone. Turning it off
// (unset the flag, restart the agent) removes pt-br0's RX root at once:
// dropping it loses no packet, it only stops shaping downloads, and a stale
// one would squeeze every guest booted after the rollback into its one
// default class. The IFB goes only when it is certain no link still redirects
// into it; if a guest still does, or the links cannot be listed or one's
// filters cannot be read, the IFB stays and its removal is retried on every
// TAP teardown and every minute until it is done.
//
// What this does not do: download (guest RX) shaping happens on pt-br0, after
// the traffic has already crossed the uplink. It decides how guests share what
// arrives, and it slows TCP senders by dropping, but it cannot stop a sender
// from filling the uplink's receive side, so it gives the host no guaranteed
// ingress headroom on the physical link.

import (
	"fmt"
	"log"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	envNetFairLinkMbps  = "PT_NET_FAIR_LINK_MBPS"
	envNetFairGuestPct  = "PT_NET_FAIR_GUEST_PCT"
	envNetFairFloorMbps = "PT_NET_FAIR_FLOOR_MBPS"
	envNetFairTxMbps    = "PT_NET_FAIR_TX_MBPS"
	// envNetFairBatch=1 lets attaches that queue together share one tc run
	// (fairAttach). Unset, every attach runs tc on its own, as before.
	envNetFairBatch = "PT_NET_FAIR_BATCH"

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
// already exist: they are then kept and only the shared classes are re-set to
// c. At an agent start they never do (fairResetHostQdiscs runs first).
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
func fairTapCmds(c *fairShareCfg, tap, mac string, id uint16, floor uint64) []string {
	return []string{
		fairTxClassCmd(c, id, floor),
		fmt.Sprintf("qdisc replace dev %s parent %d:%x fq_codel", fairTxDev, fairTxMajor, id),
		fairRxClassCmd(c, id, floor),
		fmt.Sprintf("qdisc replace dev %s parent %d:%x fq_codel", bridgeName, fairRxMajor, id),
		fmt.Sprintf("filter replace dev %s parent %d: protocol all pref %d handle 0x%x flower dst_mac %s classid %d:%x", bridgeName, fairRxMajor, fairRxFilterPref, id, strings.ToLower(mac), fairRxMajor, id),
		fmt.Sprintf("qdisc replace dev %s clsact", tap),
		fmt.Sprintf("filter replace dev %s ingress pref 1 handle 1 matchall action skbedit priority %d:%x pipe action mirred egress redirect dev %s", tap, fairTxMajor, id, fairTxDev),
	}
}

func fairTxClassCmd(c *fairShareCfg, id uint16, floor uint64) string {
	return fmt.Sprintf("class replace dev %s parent %d:%d classid %d:%x htb %s", fairTxDev, fairTxMajor, fairRootMinor, fairTxMajor, id, htbRates(floor, c.TxMbps))
}

func fairRxClassCmd(c *fairShareCfg, id uint16, floor uint64) string {
	return fmt.Sprintf("class replace dev %s parent %d:%d classid %d:%x htb %s", bridgeName, fairRxMajor, fairRootMinor, fairRxMajor, id, htbRates(floor, c.GuestMbps))
}

// fairFloorFor is the floor each of n guests gets: the configured floor, or
// less once n guests plus the default class would need more than the budget
// (each then gets an equal share of it). 0 = n guests cannot each get 1 Mb/s.
func fairFloorFor(c *fairShareCfg, n int) uint64 {
	if share := c.GuestMbps / uint64(n+1); share < c.FloorMbps {
		return share
	}
	return c.FloorMbps
}

// fairRescaleCmds re-sets both default classes and every guest class in ids
// to floor; ceilings are unchanged (the TX default class's ceiling is its
// floor, as fairHostCmds sets it).
func fairRescaleCmds(c *fairShareCfg, ids []uint16, floor uint64) []string {
	cmds := []string{
		fmt.Sprintf("class replace dev %s parent %d:%d classid %d:%d htb %s", fairTxDev, fairTxMajor, fairRootMinor, fairTxMajor, fairDefaultMinor, htbRates(floor, floor)),
		fmt.Sprintf("class replace dev %s parent %d:%d classid %d:%d htb %s", bridgeName, fairRxMajor, fairRootMinor, fairRxMajor, fairDefaultMinor, htbRates(floor, c.GuestMbps)),
	}
	for _, id := range ids {
		cmds = append(cmds, fairTxClassCmd(c, id, floor), fairRxClassCmd(c, id, floor))
	}
	return cmds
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

// tcRunAll is tcRun that carries on past a failed line (tc -force): for
// undoing, where one missing object must not leave the rest behind. A var for
// tests.
var tcRunAll = func(lines []string) ([]byte, error) {
	cmd := exec.Command("tc", "-force", "-batch", "-")
	cmd.Stdin = strings.NewReader(strings.Join(lines, "\n") + "\n")
	return cmd.CombinedOutput()
}

// tcShow returns `tc <args>` output ("" on error). A var for tests.
var tcShow = func(args ...string) string {
	out, _ := tcShowErr(args...)
	return out
}

// tcShowErr is tcShow with its error, for a caller that must not read a
// failure as "nothing there". A var for tests.
var tcShowErr = func(args ...string) (string, error) {
	out, err := exec.Command("tc", args...).CombinedOutput()
	return string(out), err
}

var (
	fairMu   sync.Mutex
	fairTaps = map[string]uint16{} // TAP -> class id, for teardown
	// fairFloorSet is the floor every tracked class and both default classes
	// were last set to; 0 = not known (a failed batch), so the next attach or
	// detach re-sets them all.
	fairFloorSet uint64
	// fairStartupGuests is how many recovered guests fairShareStartup is about
	// to attach: their floors are sized for all of them from the first attach,
	// instead of re-set once per guest.
	fairStartupGuests int
)

// fairLiveIDsLocked returns the distinct class ids of tracked TAPs other than
// skip whose link still exists, and drops entries whose link is gone (the
// orphan-TAP reaper deletes links without teardownTAP). fairMu held.
func fairLiveIDsLocked(skip string) []uint16 {
	return fairLiveIDsExceptLocked(map[string]bool{skip: true})
}

// fairLiveIDsExceptLocked is fairLiveIDsLocked for a set of TAPs to skip: the
// TAPs of one attach batch. fairMu held.
//
// A dropped entry's class, fq_codel and RX filter go with it here, unless a
// live TAP holds the same id. Its own detach cannot do it: teardownTAPOrdered
// deletes the link first and only then waits for fairMu, so in a burst another
// attach or detach takes fairMu in between, lands here, and drops the entry;
// the detach then finds nothing in fairTaps and returns. Before this, every
// such guest left its entries for good: a 100-create burst on prod
// pt-us-east-fast-1 (2026-12-20) left 124 of them, each with its filter and
// both classes, and a lone create and delete left none.
func fairLiveIDsExceptLocked(skip map[string]bool) []uint16 {
	seen := map[uint16]bool{}
	var ids, gone []uint16
	for tap, id := range fairTaps {
		if skip[tap] {
			continue
		}
		if !fairLinkExists(tap) {
			delete(fairTaps, tap)
			gone = append(gone, id)
			continue
		}
		if !seen[id] {
			seen[id] = true
			ids = append(ids, id)
		}
	}
	if len(gone) > 0 && fairActive.Load() != nil {
		var cmds []string
		dropped := map[uint16]bool{}
		for _, id := range gone {
			// A TAP of this batch (skip) may be about to take the id: its own
			// lines replace the classes after these deletes, in the same order.
			if !seen[id] && !dropped[id] {
				dropped[id] = true
				cmds = append(cmds, fairUntapCmds(id)...)
			}
		}
		if len(cmds) > 0 {
			tcRunAll(cmds) // best effort, as in fairShareDetachTap
		}
	}
	return ids
}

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
// between a tc run and the bookkeeping after it.
//
// Attaches that arrive together go to tc together (group commit). Every attach
// queues itself, then takes fairMu; whoever holds it runs every queued attach
// in ONE tc batch, and the others find their answer waiting when they get the
// lock. One tc process per attach, all serialized on fairMu, is what a burst
// used to wait for: tc is a fork and exec, ~15 ms on a busy host, so 80
// restores landing at once queued for up to 1.2 s each in tapup= (Prod OVH
// pt-us-east-fast-1, a c100, 2026-12-19: tapup p50 583 ms, p90 1,182 ms,
// against 5 ms before fair sharing). A lone attach is a batch of one and runs
// exactly as before. Only with PT_NET_FAIR_BATCH=1: otherwise nothing queues,
// and each attach takes fairMu and runs its own tc, as before batching.
func fairAttach(tap, mac string, recovered bool) error {
	c := fairActive.Load()
	if c == nil {
		return nil
	}
	id, err := fairClassID(mac)
	if err != nil {
		return err
	}
	r := &fairAttachReq{tap: tap, mac: mac, id: id, keepRedirect: recovered && fairTapRedirects(tap), done: make(chan error, 1)}
	if !fairBatchOn() {
		// The old path, unchanged: each attach its own tc run, and it returns as
		// soon as that run is done, not after the ones queued with it.
		fairMu.Lock()
		defer fairMu.Unlock()
		return fairAttachOneLocked(c, r)
	}
	fairQueueMu.Lock()
	fairQueue = append(fairQueue, r)
	fairQueueMu.Unlock()
	fairMu.Lock()
	defer fairMu.Unlock()
	// A holder of fairMu before us may have taken this attach in its batch: it
	// answers before it lets go of fairMu, so the answer is here now or never
	// will be without us.
	select {
	case err := <-r.done:
		return err
	default:
	}
	fairQueueMu.Lock()
	batch := fairQueue
	fairQueue = nil
	fairQueueMu.Unlock()
	// Whatever happens in the batch (a panic a caller recovers included), every
	// other request in it is answered before fairMu goes: one left unanswered
	// would hold its goroutine on <-done with fairMu, and every later attach and
	// detach behind it. done is buffered and only its owner reads it, after it
	// holds fairMu, so another request's empty done here is one the batch did
	// not answer. Ours is read below, before this runs: it is skipped.
	defer func() {
		for _, q := range batch {
			if q == r {
				continue
			}
			select {
			case q.done <- fmt.Errorf("fair-share: attach %s: its batch stopped before answering it", q.tap):
			default:
			}
		}
	}()
	fairAttachBatchLocked(c, batch)
	return <-r.done
}

// fairAttachReq is one attach waiting in fairQueue.
type fairAttachReq struct {
	tap, mac     string
	id           uint16
	keepRedirect bool
	done         chan error // buffered: the batch answers without waiting
}

var (
	// fairQueueMu guards fairQueue, the attaches waiting for fairMu. It is held
	// only to append or to take the whole queue, never across tc.
	fairQueueMu sync.Mutex
	fairQueue   []*fairAttachReq
)

// fairAttachBatchLocked attaches every request of batch and answers each on its
// done channel. Admission is per request, in queue order, exactly as one
// attach after another would decide it; the floor is the one the last admitted
// guest sets, which is where one-by-one attaches would leave every class. The
// others are lowered first, then each new guest is added at that floor, so
// the floors never add up past the budget, not even between two lines. If the
// batch fails, tc does not say whose line it was: every admitted request is
// then attached again on its own (fairAttachOneLocked), which answers it with
// its own error and undoes its own part, as before batching. fairMu held.
func fairAttachBatchLocked(c *fairShareCfg, batch []*fairAttachReq) {
	if len(batch) == 1 {
		batch[0].done <- fairAttachOneLocked(c, batch[0])
		return
	}
	skip := make(map[string]bool, len(batch))
	for _, r := range batch {
		skip[r.tap] = true
	}
	others := fairLiveIDsExceptLocked(skip)
	ids := make(map[uint16]bool, len(others)+len(batch))
	for _, o := range others {
		ids[o] = true
	}
	var admitted []*fairAttachReq
	var floor uint64
	guests := 0 // n of the last admitted request
	for _, r := range batch {
		n := len(ids)
		if !ids[r.id] {
			n++
		}
		if fairStartupGuests > n {
			n = fairStartupGuests
		}
		f := fairFloorFor(c, n)
		if f == 0 {
			r.done <- fmt.Errorf("fair-share: attach %s refused: %d guests cannot each get 1 Mb/s of the %d Mb/s guest budget", r.tap, n, c.GuestMbps)
			continue
		}
		ids[r.id] = true
		admitted = append(admitted, r)
		floor, guests = f, n
	}
	if len(admitted) == 0 {
		return
	}
	var cmds []string
	if floor != fairFloorSet {
		cmds = fairRescaleCmds(c, others, floor)
		if floor < c.FloorMbps {
			log.Printf("[host-agent] fair-share: %d guests: floor lowered from %d to %d Mb/s each so all floors fit the %d Mb/s guest budget",
				guests, c.FloorMbps, floor, c.GuestMbps)
		}
	}
	for _, r := range admitted {
		tapCmds := fairTapCmds(c, r.tap, r.mac, r.id, floor)
		if r.keepRedirect {
			tapCmds = tapCmds[:len(tapCmds)-2]
		}
		cmds = append(cmds, tapCmds...)
	}
	out, err := tcRun(cmds)
	if err == nil {
		for _, r := range admitted {
			fairTaps[r.tap] = r.id
		}
		fairFloorSet = floor
		for _, r := range admitted {
			r.done <- nil
		}
		return
	}
	fairFloorSet = 0 // the batch stopped part way: re-set every floor next time
	log.Printf("[host-agent] fair-share: a batch of %d attaches failed, attaching them one by one: %v: %s", len(admitted), err, strings.TrimSpace(string(out)))
	// The lines that did apply hold classes at the batch's floor, sized for
	// all its guests. One by one, the first retries would count fewer guests
	// and raise every class back up while those are still there, past the
	// budget; so they are sized for the batch's count, as at an agent start
	// (fairStartupGuests). Floors rise again with the next detach.
	prev := fairStartupGuests
	if guests > fairStartupGuests {
		fairStartupGuests = guests
	}
	defer func() { fairStartupGuests = prev }()
	for _, r := range admitted {
		// The batch may have added this TAP's redirect before it stopped, and a
		// matchall cannot be replaced: keep one that is there.
		r.keepRedirect = r.keepRedirect || fairTapRedirects(r.tap)
		r.done <- fairAttachOneLocked(c, r)
	}
}

// fairBatchOn reports PT_NET_FAIR_BATCH=1, read at each batch so a test or an
// agent restart with the line removed turns it off.
func fairBatchOn() bool { return strings.TrimSpace(os.Getenv(envNetFairBatch)) == "1" }

// fairAttachOneLocked attaches one TAP on its own: one tc batch for it alone.
// fairMu held.
func fairAttachOneLocked(c *fairShareCfg, r *fairAttachReq) error {
	// Admission. This guest's id joins the others' (a reused id adds none),
	// and every floor is sized so all of them plus the default class fit the
	// budget.
	tap, mac, id := r.tap, r.mac, r.id
	others := fairLiveIDsLocked(tap)
	held := false
	for _, o := range others {
		held = held || o == id
	}
	n := len(others)
	if !held {
		n++
	}
	if fairStartupGuests > n {
		n = fairStartupGuests
	}
	floor := fairFloorFor(c, n)
	if floor == 0 {
		return fmt.Errorf("fair-share: attach %s refused: %d guests cannot each get 1 Mb/s of the %d Mb/s guest budget", tap, n, c.GuestMbps)
	}
	var cmds []string
	if floor != fairFloorSet {
		// The others are lowered first, so the floors never add up past the
		// budget, not even between two lines of this batch.
		cmds = fairRescaleCmds(c, others, floor)
		if floor < c.FloorMbps {
			log.Printf("[host-agent] fair-share: %d guests: floor lowered from %d to %d Mb/s each so all floors fit the %d Mb/s guest budget",
				n, c.FloorMbps, floor, c.GuestMbps)
		}
	}
	tapCmds := fairTapCmds(c, tap, mac, id, floor)
	if r.keepRedirect {
		tapCmds = tapCmds[:len(tapCmds)-2] // the TAP's clsact and redirect are there
	}
	if out, err := tcRun(append(cmds, tapCmds...)); err != nil {
		fairFloorSet = 0 // the batch stopped part way: re-set every floor next time
		// Undo what did apply: this guest's classes and RX filter, unless a
		// live TAP holds the same id (they are its classes too). A fresh
		// TAP's clsact and filter go with the TAP, which the caller deletes.
		// A recovered TAP that keeps its redirect then lands in the default
		// TX class, held to the floor, until its next boot.
		if !held {
			if uout, uerr := tcRunAll(fairUntapCmds(id)); uerr != nil {
				log.Printf("[host-agent] fair-share: undo %s (class %x): %v: %s", tap, id, uerr, strings.TrimSpace(string(uout)))
			}
		}
		return fmt.Errorf("fair-share: attach %s: %w: %s", tap, err, strings.TrimSpace(string(out)))
	}
	fairTaps[tap] = id
	fairFloorSet = floor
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
	c := fairActive.Load()
	if c == nil && fairOffPending.Load() {
		// Off, with an IFB left to remove: this TAP may have been the last
		// one redirecting into it.
		select {
		case fairOffWake <- struct{}{}:
		default:
		}
	}
	if !ok || c == nil {
		return
	}
	others := fairLiveIDsLocked("")
	for _, oid := range others {
		if oid == id {
			return // a live TAP holds the same id
		}
	}
	// Under fairMu, like attach, so a new TAP on this id cannot attach between
	// the check above and the delete. Every line is tried, so a filter that is
	// already gone does not keep the classes. Best effort: a leaked class
	// carries no traffic.
	tcRunAll(fairUntapCmds(id))
	// One guest fewer: the others' floors rise back, after the delete, so they
	// never add up past the budget.
	if floor := fairFloorFor(c, len(others)); floor > 0 && floor != fairFloorSet {
		if out, err := tcRun(fairRescaleCmds(c, others, floor)); err != nil {
			fairFloorSet = 0
			log.Printf("[host-agent] fair-share: re-set floors to %d Mb/s: %v: %s", floor, err, strings.TrimSpace(string(out)))
			return
		}
		fairFloorSet = floor
	}
}

// fairLinkExists is linkExists, a var for tests.
var fairLinkExists = linkExists

// fairShareStartup installs the host qdiscs fresh (after a restart, it first
// deletes the ones an earlier run left) and attaches every recovered guest,
// held ones included. Called once, after
// recoverRunningVMs and before the poll loop starts any VM.
func fairShareStartup() {
	c := fairShareFromEnv()
	if c == nil {
		if !fairShareOffCleanup() {
			fairOffPending.Store(true)
			go fairOffRetryLoop()
		}
		return
	}
	// Start from fresh host qdiscs. The ones an earlier run left hold a class,
	// a fq_codel and a filter for every guest that went away without a detach
	// this agent could see (one gone while it was down, a TAP replaced under a
	// name the map still held): fairShareDetachTap only deletes what fairTaps
	// knows. Nothing ever removed them, and every tc change on those devices
	// pays for them: prod pt-us-east-fast-1 on 2026-12-20 held 5,292 RX and
	// 4,786 TX classes for 3 live guests, and a 100-create burst's tapup= was
	// p50 461 / p90 646 ms there against 3 ms on a host without sharing. The
	// recovered guests are attached again just below.
	if rx, tx := fairResetHostQdiscs(); rx+tx > 0 {
		log.Printf("[host-agent] fair-share: started from fresh host qdiscs (dropped %d RX and %d TX classes an earlier run left)", rx, tx)
	}
	if err := fairShareInstallHost(c); err != nil {
		log.Printf("[host-agent] WARN fair-share: %v: sharing stays OFF, guests keep %s", err, envVMNetMbps)
		return
	}
	fairMu.Lock()
	fairFloorSet = 0 // classes an earlier run left may carry another floor
	fairMu.Unlock()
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
	// Guests held after a failed startup probe (recovery_pending.go) are still
	// running and are not in vms[] yet; nothing attaches them later, and the
	// reset above took their classes, so they are attached here too.
	held := map[string]bool{}
	for _, t := range live {
		held[t.tap] = true
	}
	for _, p := range pendingBindings() {
		if !held[p.tap] {
			held[p.tap] = true
			live = append(live, tm{p.tap, p.mac})
		}
	}
	var up []tm
	for _, t := range live {
		if linkExists(t.tap) {
			up = append(up, t)
		}
	}
	// Size the floors for every recovered guest from the first attach, rather
	// than re-set all of them once per guest.
	fairMu.Lock()
	fairStartupGuests = len(up)
	fairMu.Unlock()
	for _, t := range up {
		if err := fairAttach(t.tap, t.mac, true); err != nil {
			log.Printf("[host-agent] WARN fair-share: recovered %s: %v", t.tap, err)
		}
	}
	fairMu.Lock()
	fairStartupGuests = 0
	fairMu.Unlock()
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

// fairShareOffCleanup removes what an earlier ON run left and reports whether
// nothing is left. pt-br0's RX root always goes: removing it drops nothing,
// and kept, it would hold every guest booted after the rollback in its single
// default class. The IFB goes only when it is certain no link still redirects
// into it. Otherwise it stays: removing the IFB would black-hole that guest's
// TX, and removing only its filter would lift its TX ceiling.
func fairShareOffCleanup() bool {
	fairRemoveRxRoot()
	netStepFairTC.spawned.Add(1) // its `tc qdisc show` (net_nospawn.go's count)
	if !fairLinkExists(fairTxDev) {
		return true
	}
	if why := fairIFBInUse(); why != "" {
		if why != fairOffLastWhy {
			log.Printf("[host-agent] fair-share is OFF but %s: keeping the IFB (retried on every TAP teardown and every minute)", why)
			fairOffLastWhy = why
		}
		return false
	}
	fairRemoveHost()
	log.Printf("[host-agent] fair-share OFF: removed the host qdiscs an earlier run left")
	return true
}

var (
	// fairOffPending is set while fair sharing is off and an IFB an earlier
	// run left still has to go; fairShareDetachTap then wakes the retry loop.
	fairOffPending atomic.Bool
	fairOffWake    = make(chan struct{}, 1)
	// fairOffRetryEvery is the retry loop's period. A var for tests.
	fairOffRetryEvery = time.Minute
	// fairOffLastWhy is the reason last logged, so a retry logs only a change.
	// Written only by fairShareOffCleanup's single caller at a time
	// (fairShareStartup, then the retry loop).
	fairOffLastWhy string
)

// fairOffRetryLoop retries the cleanup after a TAP teardown and every
// fairOffRetryEvery until nothing is left, so a host rolled back with guests
// still live sheds the IFB once the last of them goes, without a restart.
func fairOffRetryLoop() {
	defer guard("fairOffRetryLoop")
	t := time.NewTicker(fairOffRetryEvery)
	defer t.Stop()
	for {
		woke := false
		select {
		case <-fairOffWake:
			woke = true
		case <-t.C:
		}
		// A TAP teardown's wake, with PT_NET_NOSPAWN=1 (net_nospawn.go): while the
		// link that kept the IFB on the last scan is still the same link (its
		// ifindex), the guest that redirects has not gone, and the scan (a tc
		// process per link, 7 per delete on the prod OVH host) would find it
		// again. The minute tick still scans every link.
		if woke && netNoSpawn() && fairOffBlockerStands() {
			continue
		}
		if fairShareOffCleanup() {
			fairOffPending.Store(false)
			return
		}
	}
}

// fairIFBInUse returns "" only when every link was listed and read and none
// redirects into the IFB; otherwise, why the IFB must stay. Every link is
// read, not only the guest TAP prefixes, so a TAP kind added later cannot be
// missed (reading a link's filters changes nothing on it). A read that fails
// counts as in use, unless the link has gone meanwhile.
func fairIFBInUse() string {
	fairOffBlocker = fairOffLink{}
	links, err := fairListLinks()
	if err != nil {
		return fmt.Sprintf("the links cannot be listed (%v)", err)
	}
	if len(links) == 0 {
		return "the link list is empty" // never true on a live host (lo)
	}
	for _, n := range links {
		if n == fairTxDev {
			continue
		}
		idx := ""
		if netNoSpawn() {
			idx = fairLinkIfindex(n) // for fairOffBlocker, read only with the flag
		}
		out, err := tcShowErr("filter", "show", "dev", n, "ingress")
		netStepFairTC.spawned.Add(1)
		if err != nil {
			if !fairLinkExists(n) {
				continue // gone between the listing and the read
			}
			return fmt.Sprintf("%s's ingress filters cannot be read (%v: %s)", n, err, strings.TrimSpace(out))
		}
		if strings.Contains(out, fairTxDev) {
			// The same link before and after the read: a teardown's wake can look
			// at it alone (fairOffBlockerStands).
			if idx != "" && fairLinkIfindex(n) == idx {
				fairOffBlocker = fairOffLink{name: n, ifindex: idx}
			}
			return fmt.Sprintf("%s still redirects to %s", n, fairTxDev)
		}
	}
	return ""
}

// fairOffLink is a link by name and ifindex: the kernel does not hand an
// ifindex out again while the counter has not wrapped, so the same name and
// index is the same link.
type fairOffLink struct{ name, ifindex string }

// fairOffBlocker is the link the last fairIFBInUse found still redirecting
// into the IFB; zero when the last scan ended any other way. Read and written
// only by fairShareOffCleanup's single caller at a time, as fairOffLastWhy.
var fairOffBlocker fairOffLink

// fairOffBlockerStands reports whether that link is still there, as the same
// link. While fair sharing is off nothing in the agent changes a TAP's ingress
// filters, so its redirect is still there too.
func fairOffBlockerStands() bool {
	b := fairOffBlocker
	return b.name != "" && b.ifindex != "" && fairLinkIfindex(b.name) == b.ifindex
}

// fairLinkIfindex is a link's ifindex as sysfs prints it, "" when it is gone.
// A var for tests.
var fairLinkIfindex = func(name string) string {
	b, err := os.ReadFile(filepath.Join(netClassDir, name, "ifindex"))
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}

// fairListLinks lists every network interface. A var for tests.
var fairListLinks = func() ([]string, error) {
	ents, err := os.ReadDir(netClassDir)
	if err != nil {
		return nil, err
	}
	names := make([]string, 0, len(ents))
	for _, e := range ents {
		names = append(names, e.Name())
	}
	return names, nil
}

// fairRemoveRxRoot deletes pt-br0's RX root, if it is ours. A var for tests.
var fairRemoveRxRoot = func() {
	if strings.Contains(tcShow("qdisc", "show", "dev", bridgeName, "root"), fmt.Sprintf("htb %d:", fairRxMajor)) {
		exec.Command("tc", "qdisc", "del", "dev", bridgeName, "root").Run()
	}
}

// fairResetHostQdiscs deletes both fair-share roots, each only if it is ours,
// and reports how many classes each held. It keeps the IFB: a live guest's TAP
// redirects into it, and its root comes back with fairShareInstallHost. A var
// for tests.
var fairResetHostQdiscs = func() (rx, tx int) {
	del := func(dev string, major int) int {
		if !strings.Contains(tcShow("qdisc", "show", "dev", dev, "root"), fmt.Sprintf("htb %d:", major)) {
			return 0
		}
		n := strings.Count(tcShow("class", "show", "dev", dev), "class htb ")
		if out, err := exec.Command("tc", "qdisc", "del", "dev", dev, "root").CombinedOutput(); err != nil {
			log.Printf("[host-agent] WARN fair-share: tc qdisc del dev %s root: %v: %s", dev, err, strings.TrimSpace(string(out)))
			return 0
		}
		return n
	}
	rx = del(bridgeName, fairRxMajor)
	if fairLinkExists(fairTxDev) {
		tx = del(fairTxDev, fairTxMajor)
	}
	return rx, tx
}

// fairRemoveHost deletes the RX root and the IFB. A var for tests.
var fairRemoveHost = func() {
	fairRemoveRxRoot()
	exec.Command("ip", "link", "del", fairTxDev).Run()
}
