package main

import (
	"encoding/binary"
	"fmt"
	"log"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/sys/unix"
)

// A warm fork's network move, without fixed waits (flags.restore_net_fast_verify,
// off by default).
//
// restoreClone's net= is the time from the clone's TAP joining the bridge until
// the guest answers on its new address (verifyGuestOnIP) and its link has settled
// (waitGuestNetSettled). Most of it is the guest's own move: reconfigure_net
// replies first and the in-VM agent applies the MAC, the link settle, IPv6 and
// then IPv4 afterwards. On Prod us-node1 (2026-12-17, 53 restores) attach= + net=
// was 51-93 ms whatever the attach took: 2-3 ms attaches had net= 44-90, the
// browsers' 51-71 ms attaches (their egress policy) net= 5-18. Of what is left,
// two parts are the host's and are fixed:
//
//   - Noticing the address. The verify's dial makes the host ARP for newIP once,
//     at the attach, before the guest holds it; the kernel asks again only every
//     100 ms (bridge_neigh.go) and a second dial does not ask sooner. A guest that
//     sends nothing of its own after its move is seen at the next 100 ms step, or,
//     past the dial's 150 ms timeout, after an `ip neigh`, a 50 ms sleep and the
//     next step. Dev h3, a node:22 template: the guest's link-local address was up
//     at 70-96 ms and its address seen at 88-90 ms when it ARPed for its gateway
//     itself, at 211 and 270 ms when it did not.
//   - The settle wait. A second guest exec, started only after the verify: a
//     shell in a guest whose memory is still faulting in. 6-179 ms on Dev (p50
//     75 over 55 restores), ~5 ms on Prod (net= of the browser restores above,
//     whose address was already there).
//
// With the flag on:
//
//   - The settle exec starts as soon as reconfigure_net has replied, and its
//     script waits in the guest until the move is complete (newIP a local
//     address, the default route back on eth0) before it runs the same settle
//     loop (guestLinkSettleLoop), so the loop still sees the link as it is after
//     the move (guestNewIPSettleScript says why for each apply path). It runs
//     while the guest moves, not after. When it did not see the move complete
//     (no /proc/net/fib_trie or /proc/net/route, the exec failed, or the 2 s
//     bound), or reconfigure_net went out more than once (a verify re-send, or a
//     retry of the first send: a later copy may bounce the link again),
//     waitGuestNetSettled runs after the verify exactly as before.
//   - The verify asks for newIP itself while its dial waits: an ARP request for
//     newIP sent straight to the clone's own TAP (AF_PACKET), first after 2 ms,
//     then every 4, 8 and 10 ms. The guest's reply resolves the host's neighbour
//     entry and releases the dial's SYN, so the dial is answered within one
//     probe of the guest taking the address. No sleep between rounds beyond that
//     cadence; reconfigure_net is re-sent at most every 200 ms, as the old rounds
//     did; the deadline is the caller's (8 s).
//
// What proves the address is unchanged: a dial the guest at newIP accepted or
// refused, else a resolved neighbour entry (verifyDialReachedGuest, neighResolved).
// A guest that never takes newIP still fails the restore at the deadline, and
// the sandbox is not reported running before its link has settled. The probe
// only asks the question the kernel's own ARP asks, on one guest's port instead
// of the whole bridge; a host that cannot open the socket verifies with the
// kernel's ARP alone.

// restoreNetFastVerify is the CP's flags.restore_net_fast_verify, as the last
// heartbeat answer carried it. Off until a CP says otherwise, and off from a CP
// that predates the field.
var restoreNetFastVerify atomic.Bool

// noteRestoreNetFastVerify applies the heartbeat's field. nil: the CP did not
// send it, and the setting stays as it was.
func noteRestoreNetFastVerify(v *bool) {
	if v == nil {
		return
	}
	if old := restoreNetFastVerify.Swap(*v); old != *v {
		log.Printf("[host-agent] restore network move: early settle and ARP-probed verify = %v (flags.restore_net_fast_verify)", *v)
	}
}

// The fast verify's cadence. Vars for tests.
var (
	fastVerifyFirstPause = 2 * time.Millisecond
	fastVerifyMaxPause   = 10 * time.Millisecond
	fastVerifyResendGap  = 200 * time.Millisecond
)

// netSettleAfterVerify is the settle a fast move falls back to. A var for tests.
var netSettleAfterVerify = waitGuestNetSettled

// neighResolved reads `ip neigh show` output: any resolved lladdr (not a
// specific MAC; see verifyGuestOnIP for why).
func neighResolved(last string) bool {
	return strings.Contains(last, "lladdr ") && !strings.Contains(last, "failed") && !strings.Contains(last, "incomplete")
}

// fastVerifyResult is what one fast verify did, for the restore's log line.
type fastVerifyResult struct {
	how     string // "dial" (the guest answered), "neigh" (a resolved entry) or "garp" (its announcement, restore_one_trip.go)
	dials   int
	probes  int
	resends int
	took    time.Duration
}

// verifyGuestOnIPFast is verifyGuestOnIP with the guest asked for newIP every few
// milliseconds while the dial waits, and no sleep between rounds (file comment).
// The proof and the deadline are verifyGuestOnIP's.
func verifyGuestOnIPFast(sandboxID, tapName, newIP, newMac string, refuseIP6 bool, deadline time.Duration) (res fastVerifyResult, err error) {
	return verifyGuestOnIPFastOpts(sandboxID, tapName, newIP, newMac, refuseIP6, deadline, fastVerifyOpts{})
}

// fastVerifyOpts are flags.restore_one_trip's additions to the fast verify
// (restore_one_trip.go). The zero value is verifyGuestOnIPFast.
type fastVerifyOpts struct {
	// announced is closed once the guest's own ARP for newIP from newMac was
	// seen on its TAP (garpWatch): the verify passes then ("garp"), as it
	// does on a dial the guest answered.
	announced <-chan struct{}
	// portReady, when set, must hold for an announcement to count (the TAP's
	// bridge port forwards: tapForwarding); until it does the verify goes on
	// with its dial and probes, and looks at the port again at each probe.
	// It proves the port's state, not that the bridge's nft rules pass the
	// guest's frames: attachTAPBridge has installed its bindings by then.
	portReady func() bool
	// liveMAC: a re-send asks for the move without a link bounce
	// (reconfigure_net live_mac), as the one-trip move was made.
	liveMAC bool
}

// verifyGuestOnIPFastOpts is verifyGuestOnIPFast with o.
func verifyGuestOnIPFastOpts(sandboxID, tapName, newIP, newMac string, refuseIP6 bool, deadline time.Duration, o fastVerifyOpts) (res fastVerifyResult, err error) {
	start := time.Now()
	defer func() { res.took = time.Since(start) }()
	end := start.Add(deadline)
	probe, closeProbe, perr := verifyARPProbe(tapName, newIP)
	if perr != nil {
		log.Printf("[host-agent] %s fast verify: no ARP probe on %s (%v); the kernel's ARP alone", sandboxID, tapName, perr)
		probe, closeProbe = func() error { return perr }, func() {}
	}
	defer closeProbe()
	addr := net.JoinHostPort(newIP, "8000")
	pause := fastVerifyFirstPause
	// The caller sent reconfigure_net just before the attach.
	lastSend := start
	var last string
	seen := false // the guest's announcement came (fastVerifyOpts.announced)
	for time.Now().Before(end) {
		select {
		case <-o.announced:
			seen = true
			o.announced = nil
		default:
		}
		if seen && (o.portReady == nil || o.portReady()) {
			res.how = "garp"
			return res, nil
		}
		res.dials++
		done := make(chan error, 1)
		go func() {
			c, err := verifyDial(addr)
			if err == nil {
				c.Close()
			}
			done <- err
		}()
		// While the dial's SYN waits behind the unresolved neighbour entry, ask
		// the guest for newIP ourselves: its reply resolves the entry.
		tick := time.NewTimer(pause)
		var derr error
	wait:
		for {
			select {
			case derr = <-done:
				tick.Stop()
				break wait
			case <-o.announced:
				seen = true
				o.announced = nil
				if o.portReady != nil && !o.portReady() {
					continue // the port does not forward yet: the next probe looks again
				}
				// The guest announced newIP itself; the dial left behind ends on
				// its own timeout.
				tick.Stop()
				res.how = "garp"
				return res, nil
			case <-tick.C:
				if seen && o.portReady != nil && o.portReady() {
					res.how = "garp"
					return res, nil
				}
				if probe() == nil {
					res.probes++
				}
				if pause *= 2; pause > fastVerifyMaxPause {
					pause = fastVerifyMaxPause
				}
				tick.Reset(pause)
			}
		}
		if verifyDialReachedGuest(derr) {
			res.how = "dial"
			return res, nil
		}
		last = strings.ToLower(strings.TrimSpace(verifyNeigh(newIP)))
		if neighResolved(last) {
			res.how = "neigh"
			return res, nil
		}
		// The guest has not landed newIP: re-issue reconfigure_net, no more often
		// than the old rounds did (a duplicate the guest serialises behind the
		// first one only costs it a vsock round trip).
		if time.Since(lastSend) >= fastVerifyResendGap {
			if o.liveMAC {
				verifyResendLive(sandboxID, newIP, newMac, refuseIP6)
			} else {
				verifyResend(sandboxID, newIP, newMac, refuseIP6)
			}
			res.resends++
			lastSend = time.Now()
		}
		// A dial that failed at once (an unreachable) is not retried at once.
		time.Sleep(pause)
	}
	return res, fmt.Errorf("guest never reachable at %s (mac %s) on %s after %s — last neigh: %q", newIP, newMac, bridgeName, deadline, last)
}

// verifyARPProbe opens the fast verify's probe: one ARP request for ip, from the
// bridge's address (hostGwIP and the bridge's MAC, what the kernel's own request
// carries), written straight to tapName. A var for tests.
var verifyARPProbe = openARPProbe

func openARPProbe(tapName, ip string) (probe func() error, closeFn func(), err error) {
	target := net.ParseIP(ip).To4()
	src := net.ParseIP(hostGwIP).To4()
	if target == nil || src == nil {
		return nil, nil, fmt.Errorf("not an IPv4 pair: %q %q", ip, hostGwIP)
	}
	// sysfs, not net.InterfaceByName: that dumps every link on the host (one per
	// VM's TAP) to find one.
	b, err := os.ReadFile(filepath.Join(sysClassNet, tapName, "ifindex"))
	if err != nil {
		return nil, nil, err
	}
	ifindex, err := strconv.Atoi(strings.TrimSpace(string(b)))
	if err != nil {
		return nil, nil, fmt.Errorf("%s ifindex %q: %w", tapName, b, err)
	}
	b, err = os.ReadFile(filepath.Join(sysClassNet, bridgeName, "address"))
	if err != nil {
		return nil, nil, err
	}
	brMAC, err := net.ParseMAC(strings.TrimSpace(string(b)))
	if err != nil || len(brMAC) != 6 {
		return nil, nil, fmt.Errorf("%s has no Ethernet address (%q)", bridgeName, b)
	}
	fd, err := arpProbeSocket()
	if err != nil {
		return nil, nil, err
	}
	frame := arpRequestFrame(brMAC, src, target)
	to := &unix.SockaddrLinklayer{Ifindex: ifindex, Protocol: htons(unix.ETH_P_ARP), Halen: 6}
	copy(to.Addr[:6], broadcastMAC)
	return func() error { return unix.Sendto(fd, frame, unix.MSG_DONTWAIT, to) }, func() {}, nil
}

// sysClassNet is /sys/class/net; a test points it at a fake tree.
var sysClassNet = "/sys/class/net"

// arpProbeSocket is the agent's one probe socket, opened on first use and never
// closed: closing a packet socket waits for an RCU grace period
// (packet_release -> synchronize_net), 6-12 ms that a socket per restore added
// to every verify in the netns emulation (restore_net_fast_emul_test.go).
// Protocol 0: it sends and never receives. Unbound: each probe names its TAP.
// A failed open (EMFILE in a burst, say) is tried again by the next restore.
func arpProbeSocket() (int, error) {
	arpProbeMu.Lock()
	defer arpProbeMu.Unlock()
	if arpProbeFD >= 0 {
		return arpProbeFD, nil
	}
	fd, err := unix.Socket(unix.AF_PACKET, unix.SOCK_RAW|unix.SOCK_CLOEXEC, 0)
	if err != nil {
		return -1, err
	}
	arpProbeFD = fd
	return fd, nil
}

var (
	arpProbeMu sync.Mutex
	arpProbeFD = -1
)

var broadcastMAC = []byte{0xff, 0xff, 0xff, 0xff, 0xff, 0xff}

func htons(v uint16) uint16 { return v<<8 | v>>8 }

// arpRequestFrame is an Ethernet broadcast "who-has target tell src" (RFC 826),
// the 42 bytes the kernel's own ARP request puts on the wire.
func arpRequestFrame(srcMAC net.HardwareAddr, srcIP, target net.IP) []byte {
	f := make([]byte, 42)
	copy(f[0:6], broadcastMAC)
	copy(f[6:12], srcMAC)
	binary.BigEndian.PutUint16(f[12:14], unix.ETH_P_ARP)
	binary.BigEndian.PutUint16(f[14:16], 1)      // hardware: Ethernet
	binary.BigEndian.PutUint16(f[16:18], 0x0800) // protocol: IPv4
	f[18], f[19] = 6, 4
	binary.BigEndian.PutUint16(f[20:22], 1) // request
	copy(f[22:28], srcMAC)
	copy(f[28:32], srcIP.To4())
	// f[32:38], the target's hardware address, stays zero.
	copy(f[38:42], target.To4())
	return f
}

// guestNewIPSettleScript is the early settle's in-guest half: wait (200 x 10 ms,
// at most 2 s) until the guest's move is complete, then run the settle loop. The
// move is complete when the new address is a local address (a "/32 host LOCAL"
// leaf in /proc/net/fib_trie) and the default route is back on eth0
// (/proc/net/route). Every apply path takes the link down before it adds the
// address, and adds the route last: reconfigure_net's netlink path (MAC, link
// up and its own settle, IPv6, IPv4, then the route), its ip(8) fallback (down,
// MAC, flush, add, up, then the route; it also runs when the netlink path failed
// at the route, after IPv4 was on), and setGuestMAC's bounce, which comes before
// reconfigure_net. A link that goes down drops the route with it, so the route
// is what tells the last apply's end from a fallback still to come. Shell
// builtins only, but for sleep, as guestLinkSettleLoop. Each step reads eth0's
// carrier first, as the settle loop does (it processes a deferred link event on
// the spot). A guest without a readable /proc/net/fib_trie or /proc/net/route
// stops at once. Prints "<saw the move 0|1> <wait steps> <settle steps, or -
// when it did not run>". $R is a root prefix for tests.
func guestNewIPSettleScript(ip string) string {
	a := net.ParseIP(ip).To4()
	if a == nil {
		return `echo "0 0 -"`
	}
	return `f=0; j=0; ip=` + a.String() + `; ` +
		`if [ -r "$R/proc/net/fib_trie" ] && [ -r "$R/proc/net/route" ]; then while [ $j -lt 200 ]; do ` +
		`read -r _ 2>/dev/null <"$R/sys/class/net/eth0/carrier"; l=0; m=0; ` +
		`while read -r a b c _; do if [ $m = 1 ] && [ "$a $b $c" = "/32 host LOCAL" ]; then l=1; break; fi; ` +
		`m=0; if [ "$a" = "|--" ] && [ "$b" = "$ip" ]; then m=1; fi; done <"$R/proc/net/fib_trie"; ` +
		`if [ $l = 1 ]; then while read -r n d _; do if [ "$n" = eth0 ] && [ "$d" = 00000000 ]; then f=1; break; fi; ` +
		`done <"$R/proc/net/route"; fi; ` +
		`[ $f = 1 ] && break; j=$((j+1)); sleep 0.01 2>/dev/null; done; fi; ` +
		`i=-; if [ $f = 1 ]; then ` + guestLinkSettleLoop + `; fi; echo "$f $j $i"`
}

// earlyNetSettle is a settle started when reconfigure_net replied.
type earlyNetSettle struct {
	done chan earlySettleOutcome
	// sendAttempts is how many sends the first reconfigure_net took: copies
	// before the one that answered may still be applied after this settle looked.
	sendAttempts int
}

type earlySettleOutcome struct {
	sawIP       bool
	waitSteps   string // 10 ms steps it waited for newIP
	settleSteps string // 25 ms steps of the settle loop
	err         error
	took        time.Duration
}

// guestNetSettleEarlyExec runs the early settle's script in the guest and answers
// its stdout. A var for tests.
var guestNetSettleEarlyExec = func(sandboxID, script string) (string, error) {
	conn, err := dialGuestForSandbox(sandboxID, guestPort, 3*time.Second)
	if err != nil {
		return "", fmt.Errorf("dial: %w", err)
	}
	defer conn.Close()
	if err := writeJSON(conn, guestReq{Op: "exec", Cmd: []string{"sh", "-c", guestPathPrefix + "R=; " + script}}); err != nil {
		return "", fmt.Errorf("write: %w", err)
	}
	var r guestResp
	// The script's own bounds: 2 s for the address, 1.5 s for the link.
	if err := readJSON(conn, &r, 6*time.Second); err != nil {
		return "", fmt.Errorf("read: %w", err)
	}
	if r.Error != "" {
		return r.Stdout, fmt.Errorf("exec: %s", r.Error)
	}
	return r.Stdout, nil
}

// startGuestNetSettleEarly starts the settle for a clone moving onto newIP;
// sendAttempts is how many sends its reconfigure_net took.
func startGuestNetSettleEarly(sandboxID, newIP string, sendAttempts int) *earlyNetSettle {
	e := &earlyNetSettle{done: make(chan earlySettleOutcome, 1), sendAttempts: sendAttempts}
	go func() {
		t0 := time.Now()
		out, err := guestNetSettleEarlyExec(sandboxID, guestNewIPSettleScript(newIP))
		o := earlySettleOutcome{err: err}
		if f := strings.Fields(out); err == nil && len(f) == 3 {
			o.sawIP = f[0] == "1"
			o.waitSteps, o.settleSteps = f[1], f[2]
		} else if err == nil {
			o.err = fmt.Errorf("unreadable answer %q", strings.TrimSpace(out))
		}
		o.took = time.Since(t0)
		e.done <- o
	}()
	return e
}

// finishGuestNetSettle ends a restore's network move after its fast verify has
// passed: it waits for the early settle and falls back to waitGuestNetSettled
// when that settle did not see the guest's move complete, or when
// reconfigure_net was sent more than once (by the verify, or by the first
// send's own retries): a later copy may bounce the link after the early settle
// looked. Answers which settle held the restore and what the early one
// saw, for the restore's log line.
func finishGuestNetSettle(sandboxID string, e *earlyNetSettle, vr fastVerifyResult) string {
	o := <-e.done
	seen := fmt.Sprintf("(saw=%t wait=%s steps=%s %dms)", o.sawIP, o.waitSteps, o.settleSteps, o.took.Milliseconds())
	if o.err == nil && !o.sawIP && o.waitSteps == "200" && o.took >= 1500*time.Millisecond && vr.how == "neigh" {
		// The guest waited out its bound without showing the move, and the verify
		// passed on a neighbour entry alone, which a prior tenant's stale entry
		// also passes.
		log.Printf("[host-agent] WARN %s IP verify passed on the neighbour table only, and the guest did not show the new address and its route in %dms", sandboxID, o.took.Milliseconds())
	}
	if o.err != nil || !o.sawIP || vr.resends > 0 || e.sendAttempts > 1 {
		if o.err != nil {
			log.Printf("[host-agent] %s early net settle: %v; settling after the verify", sandboxID, o.err)
		}
		netSettleAfterVerify(sandboxID)
		return "after" + seen
	}
	if o.settleSteps != "0" {
		// The line waitGuestNetSettled writes, so a grep for it counts both.
		log.Printf("[host-agent] %s net settle: waited %s x 25 ms for eth0's link (early)", sandboxID, o.settleSteps)
	}
	return "early" + seen
}

// logRestoreNetFast is the fast move's line beside restoreClone TOTAL: how the
// verify passed and which settle held the restore.
func logRestoreNetFast(sandboxID string, vr fastVerifyResult, settle string) {
	log.Printf("[perf] %s restoreClone net-fast verify=%dms how=%s dials=%d probes=%d resends=%d settle=%s",
		sandboxID, vr.took.Milliseconds(), vr.how, vr.dials, vr.probes, vr.resends, settle)
}
