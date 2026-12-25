package main

// A warm fork's setup after resume in one guest request (flags.restore_one_trip,
// per org, off by default; the restore_clone payload's oneTrip).
//
// Until now restoreCloneFrom asked the resumed guest five times, each on its own
// vsock connection: the CRNG reseed, then the identity, reconfigure_net (whose
// agent sleeps 20 ms after its reply and then bounces the link for the new MAC),
// with flags.restore_net_fast_verify a settle exec (a shell), and after the IP
// verify the env write (another shell). Each request waits for the guest's one
// vCPU, which a burst of restores on a host keeps busy: on a Prod OVH host
// (2026-12-25, 25 restores of a 1-vCPU clone released together) reseed= was 51
// ms at p50 (91 p90), reconf= 8 (30) and net= 134 (193), net= being almost all
// the IP verify (101 ms at p50) waiting for the guest's bounced link.
//
// With the flag, the connection the readiness dial opened carries restore_init
// (invm-agent restoreinit.go): the agent reseeds its CRNG, moves the guest
// onto its new MAC and address without a link bounce (invm-agent netmove.go:
// virtio-net changes its MAC on a running link, so nothing drops the carrier
// and nothing appears later), sends a gratuitous ARP for the address, and
// answers once that is all done. It then writes the env and the identity and
// answers again on the same connection. The host:
//
//   - joins the TAP to the bridge only after the first answer says reseeded:
//     a clone never serves on its template's CRNG (a guest that cannot reseed
//     is refused, as before);
//   - binds the new address only: the guest has already left the template's;
//   - verifies with the guest's own announcement: a packet socket on the
//     clone's TAP, opened before the request, sees the guest's ARP for its new
//     address from its new MAC, whether it arrives before or after the bridge
//     join. Until it is seen, the fast verify's dial and ARP probes run as with
//     flags.restore_net_fast_verify, and whichever proves the address first
//     ends the verify;
//   - runs no settle: the link was never bounced, or, on a driver that cannot
//     change its MAC live, the agent settled it before the IPv4 address went
//     on, so the address the host verifies is still the guest's last change
//     (the ordering a restored Chromium needs: net::ERR_NETWORK_CHANGED, prod
//     2026-12-09);
//   - reports the sandbox running only after the second answer (env written,
//     identity done), as before after the env exec and the identity wait.
//
// An agent from before the op answers "unknown op": the restore goes the old
// way on its own connections, and the image is remembered (restoreInitOld) so
// its next restores skip the question. The agent comes from the capture, so an
// image takes the op only once it is re-captured on a host that has it. A move
// the agent reports failed is redone the old way (reconfigure_net, verify,
// settle). A missing env write is redone by the env exec.

import (
	"crypto/rand"
	"errors"
	"fmt"
	"log"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

// restoreInitOp is the in-VM agent's verb.
const restoreInitOp = "restore_init"

// errRestoreInitOld: the guest's agent predates restore_init.
var errRestoreInitOld = errors.New("the guest's agent predates restore_init")

// restoreInitFirstWait bounds the first answer (the reseed and the move), as
// reconfigureNetBudget bounds reconfigure_net's: a burst of restores can keep a
// healthy guest from answering for seconds. A var for tests.
var restoreInitFirstWait = 30 * time.Second

// guestMove is the agent's account of its move (invm-agent moveReport).
type guestMove struct {
	MAC         string           `json:"mac,omitempty"`
	IP6Notified bool             `json:"ip6_notified"`
	Live        bool             `json:"live"`
	Bounced     bool             `json:"bounced"`
	Settled     bool             `json:"settled"`
	LinkLocal   string           `json:"link_local,omitempty"`
	GARP        bool             `json:"garp"`
	Error       string           `json:"error,omitempty"`
	StepsUs     map[string]int64 `json:"steps_us,omitempty"`
	TookUs      int64            `json:"took_us"`
}

// guestInit is the second answer's env and guard report (invm-agent initReport).
type guestInit struct {
	EnvWritten bool   `json:"env_written"`
	EnvError   string `json:"env_error,omitempty"`
	Guard      string `json:"guard,omitempty"`
	TookUs     int64  `json:"took_us"`
}

type restoreInitReply struct {
	OK     bool          `json:"ok"`
	Error  string        `json:"error,omitempty"`
	Reseed *reseedReport `json:"reseed,omitempty"`
	Move   *guestMove    `json:"move,omitempty"`
	Init   *guestInit    `json:"init,omitempty"`
}

// oneTrip is a restore_init whose first answer is in.
type oneTrip struct {
	sandboxID string
	conn      net.Conn
	first     restoreInitReply
	firstTook time.Duration
	// moved: the guest is on its new MAC and address, settled; the old
	// reconfigure_net path is not needed.
	moved bool
	// envSent: the request carried the env, which the second answer reports.
	envSent bool
	// guardKind: the guard kind the request carried ("browser" or "").
	guardKind string
	// imageKey: the capture's restoreInitRSABits key.
	imageKey string

	once       sync.Once
	second     restoreInitReply
	secondErr  error
	secondTook time.Duration // from the request to the second answer
	t0         time.Time
}

// restoreInitWire builds the request: the reseed's entropy and identity, the
// network move (reconfigure_net's fields), and the env file with its guard
// kind. env nil: no env write.
func restoreInitWire(sandboxID, newIP, newMac string, refuseIP6 bool, entropy []byte, rsaKey *providedKey, envFile []byte, guardKind string) map[string]any {
	w := withGuestIP6(map[string]any{
		"op": restoreInitOp, "entropy": entropy, "identity": sandboxID, "new_identity": true,
		"ip": newIP, "mask": netmaskBits, "gateway": hostGwIP, "iface": "eth0", "mac": newMac,
	}, newIP, refuseIP6)
	if rsaKey != nil {
		w["ssh_host_keys"] = map[string]providedKey{"rsa": *rsaKey}
	}
	if len(envFile) > 0 {
		w["env_file"] = envFile
		if guardKind != "" {
			w["guard_kind"] = guardKind
		}
	}
	return w
}

// restoreInitEnv is the env file and guard kind a restore_init carries, the
// same bytes writeGuestEnv's exec writes. Nil for no env, and for a sandbox
// whose env goes through run_env (a root volume), which keeps writeGuestEnv.
func restoreInitEnv(sandboxID string, env map[string]string) (body []byte, guardKind string) {
	if len(env) == 0 || bootsFromVolume(sandboxID) {
		return nil, ""
	}
	b := buildPtEnvFile(env)
	if len(b) == 0 {
		return nil, ""
	}
	if guestEnvGuardKind(env) != "" {
		guardKind = "browser"
	}
	return []byte(b), guardKind
}

// startRestoreInit sends restore_init on conn and reads its first answer. It
// answers errRestoreInitOld for an agent that predates the op (conn is still
// usable then, and the caller closes it), and any other error when the guest did
// not confirm its reseed, which the caller refuses as before.
func startRestoreInit(sandboxID string, conn net.Conn, img cloneImage, newIP, newMac string, refuseIP6 bool, env map[string]string) (*oneTrip, error) {
	t0 := time.Now()
	entropy := make([]byte, hygieneEntropyBytes)
	if _, err := rand.Read(entropy); err != nil {
		return nil, fmt.Errorf("host entropy: %w", err)
	}
	defer func() {
		for i := range entropy {
			entropy[i] = 0
		}
	}()
	key := imageKey(img.snapDir)
	var rsaKey *providedKey
	if bits, ok := restoreInitRSABits.Load(key); ok && bits.(int) == rsaHostKeyBits {
		if k, ok := rsaHostKeys.take(); ok {
			rsaKey = &k
		}
	}
	envFile, guard := restoreInitEnv(sandboxID, env)
	ot := &oneTrip{sandboxID: sandboxID, conn: conn, envSent: envFile != nil, guardKind: guard, t0: t0}
	if err := writeJSON(conn, restoreInitWire(sandboxID, newIP, newMac, refuseIP6, entropy, rsaKey, envFile, guard)); err != nil {
		return nil, fmt.Errorf("restore_init write: %w", err)
	}
	if err := readJSON(conn, &ot.first, restoreInitFirstWait); err != nil {
		return nil, fmt.Errorf("restore_init: %w", err)
	}
	ot.firstTook = time.Since(t0)
	if !ot.first.OK && strings.HasPrefix(ot.first.Error, "unknown op") {
		restoreInitOld.Store(key, true)
		return nil, errRestoreInitOld
	}
	if !ot.first.OK {
		return nil, fmt.Errorf("restore_init: %s", guestText(ot.first.Error))
	}
	if ot.first.Reseed == nil || !ot.first.Reseed.Reseeded {
		return nil, errors.New("restore_init: the guest did not confirm the CRNG reseed")
	}
	ot.imageKey = key
	m := ot.first.Move
	// Moved: done, on the new MAC as the guest's kernel reads it back, a link
	// that was bounced (a driver without live MAC changes) settled, and every
	// IPv6 address it added announced, before IPv4. Anything else is moved
	// again the old way, settle included.
	ot.moved = m != nil && m.Error == "" && strings.EqualFold(m.MAC, newMac) && m.Settled && m.IP6Notified
	switch {
	case m != nil && m.Error != "":
		log.Printf("[host-agent] %s restore_init: the guest's move failed (%s); moving it the old way", sandboxID, guestText(m.Error))
	case m != nil && !ot.moved:
		log.Printf("[host-agent] %s restore_init: the guest's move is not complete (mac %s settled=%t ip6_notified=%t); moving it the old way", sandboxID, m.MAC, m.Settled, m.IP6Notified)
	}
	return ot, nil
}

// wait reads the second answer once: the env and the identity. A guest that
// gives none is a missing env write and a missing identity, never a refusal:
// the reseed is done.
func (ot *oneTrip) wait() (restoreInitReply, error) {
	ot.once.Do(func() {
		ot.secondErr = readJSON(ot.conn, &ot.second, hygieneBudget)
		ot.secondTook = time.Since(ot.t0)
		if ot.secondErr == nil && !ot.second.OK {
			ot.secondErr = errors.New(guestText(ot.second.Error))
		}
		if ot.secondErr == nil && ot.second.Reseed != nil {
			restoreInitRSABits.Store(ot.imageKey, ot.second.Reseed.RSAHostBits)
		}
		ot.conn.Close()
	})
	return ot.second, ot.secondErr
}

// envWritten waits for the second answer and reports whether it wrote the env.
func (ot *oneTrip) envWritten() bool {
	r, err := ot.wait()
	if err != nil {
		log.Printf("[host-agent] %s restore_init second answer: %v", ot.sandboxID, err)
		return false
	}
	if r.Init != nil && r.Init.EnvError != "" {
		log.Printf("[host-agent] %s restore_init env write: %s", ot.sandboxID, guestText(r.Init.EnvError))
	}
	return r.Init != nil && r.Init.EnvWritten
}

// hygiene is the clone hygiene's outcome, for startCloneHygiene's finish: the
// reseed of the first answer and the identity of the second.
func (ot *oneTrip) hygiene() hygieneOutcome {
	r, err := ot.wait()
	out := hygieneOutcome{path: "one-trip", took: time.Since(ot.t0)}
	if r.Reseed != nil {
		out.report = *r.Reseed
	}
	out.report.Reseeded = true // the first answer's, which the restore required
	logHygiene(ot.sandboxID, hygieneSharedImage, "one-trip", out, err)
	return out
}

// Per image (imageKey): an agent without the op, and the RSA host key size
// the second answer found (rsaHostKeyBits: the next restore brings a key).
var restoreInitOld, restoreInitRSABits sync.Map

// imageKey names one capture of snapDir: a re-capture writes a new state.json
// (another inode or time), and with it maybe another agent.
func imageKey(snapDir string) string {
	st, err := os.Stat(filepath.Join(snapDir, "state.json"))
	if err != nil {
		return snapDir
	}
	ino := uint64(0)
	if s, ok := st.Sys().(*syscall.Stat_t); ok {
		ino = s.Ino
	}
	return snapDir + "|" + strconv.FormatUint(ino, 10) + "|" + strconv.FormatInt(st.ModTime().UnixNano(), 10) + "|" + strconv.FormatInt(st.Size(), 10)
}

// restoreInitKnownOld reports whether img's agent is known to predate the op.
func restoreInitKnownOld(img cloneImage) bool {
	_, old := restoreInitOld.Load(imageKey(img.snapDir))
	return old
}

// ── the guest's announcement ────────────────────────────────────────────────

// garpWatch reports the first ARP frame on a clone's TAP whose sender is the
// guest's new address and MAC: its announcement after the move (or its answer
// to the verify's probe). The socket sits on the TAP's own receive path, ahead
// of the bridge, so it sees the guest's frames whether or not the TAP has
// joined the bridge yet.
type garpWatch struct {
	f    *os.File
	seen chan struct{}
	at   atomic.Int64 // unix ns when seen
	stop sync.Once
}

// garpWatchOpen is openGARPWatch; a test replaces it.
var garpWatchOpen = openGARPWatch

// garpWatchBound is how long a watch reads at most.
const garpWatchBound = 10 * time.Second

func openGARPWatch(tapName, ip, mac string) (*garpWatch, error) {
	want4 := net.ParseIP(ip).To4()
	hw, err := net.ParseMAC(mac)
	if want4 == nil || err != nil || len(hw) != 6 {
		return nil, fmt.Errorf("not an IPv4/Ethernet pair: %q %q", ip, mac)
	}
	b, err := os.ReadFile(filepath.Join(sysClassNet, tapName, "ifindex"))
	if err != nil {
		return nil, err
	}
	ifindex, err := strconv.Atoi(strings.TrimSpace(string(b)))
	if err != nil {
		return nil, fmt.Errorf("%s ifindex %q: %w", tapName, b, err)
	}
	// Protocol 0 until the bind: a socket made with ETH_P_ALL would see every
	// interface's frames until then.
	fd, err := unix.Socket(unix.AF_PACKET, unix.SOCK_RAW|unix.SOCK_CLOEXEC|unix.SOCK_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	if err := unix.Bind(fd, &unix.SockaddrLinklayer{Protocol: htons(unix.ETH_P_ALL), Ifindex: ifindex}); err != nil {
		unix.Close(fd)
		return nil, err
	}
	w := &garpWatch{f: os.NewFile(uintptr(fd), "garp-"+tapName), seen: make(chan struct{})}
	_ = w.f.SetReadDeadline(time.Now().Add(garpWatchBound))
	go w.read(want4, hw)
	return w, nil
}

func (w *garpWatch) read(ip net.IP, mac net.HardwareAddr) {
	rc, err := w.f.SyscallConn()
	if err != nil {
		return
	}
	buf := make([]byte, 2048)
	for {
		var n int
		var from unix.Sockaddr
		var rerr error
		if err := rc.Read(func(fd uintptr) bool {
			n, from, rerr = unix.Recvfrom(int(fd), buf, unix.MSG_DONTWAIT)
			return rerr != unix.EAGAIN
		}); err != nil || rerr != nil {
			return // closed, or past its deadline
		}
		// Only what the guest sent: a frame the host sends out to the TAP
		// (PACKET_OUTGOING) is seen here too.
		if ll, ok := from.(*unix.SockaddrLinklayer); ok && ll.Pkttype == unix.PACKET_OUTGOING {
			continue
		}
		if arpFromSender(buf[:n], ip, mac) {
			w.at.Store(time.Now().UnixNano())
			close(w.seen)
			return
		}
	}
}

// tapForwarding reports whether tapName is a bridge port in the forwarding
// state. The guest's announcement is seen on the TAP itself, before the bridge
// (often before the TAP joins it): the verify takes it as proof only once the
// port forwards, so a join that left the port blocked or disabled still fails
// the restore as an unanswered dial did.
func tapForwarding(tapName string) bool {
	b, err := os.ReadFile(filepath.Join(sysClassNet, tapName, "brport", "state"))
	return err == nil && strings.TrimSpace(string(b)) == "3" // BR_STATE_FORWARDING
}

// arpFromSender reports whether frame is an Ethernet ARP request or reply whose
// sender is (ip, mac).
func arpFromSender(frame []byte, ip net.IP, mac net.HardwareAddr) bool {
	if len(frame) < 42 || frame[12] != 0x08 || frame[13] != 0x06 {
		return false
	}
	a := frame[14:]
	if a[0] != 0 || a[1] != 1 || a[2] != 0x08 || a[3] != 0x00 || a[4] != 6 || a[5] != 4 || a[6] != 0 || (a[7] != 1 && a[7] != 2) {
		return false
	}
	return net.HardwareAddr(a[8:14]).String() == mac.String() && net.IP(a[14:18]).Equal(ip)
}

// Seen is closed once the guest's ARP was seen. A nil watch never sees it.
func (w *garpWatch) Seen() <-chan struct{} {
	if w == nil {
		return nil
	}
	return w.seen
}

// Close ends the watch. The socket's close waits for an RCU grace period
// (packet_release -> synchronize_net), so it closes behind the caller.
func (w *garpWatch) Close() {
	if w == nil {
		return
	}
	w.stop.Do(func() { go w.f.Close() })
}

// verifyResendLive is verifyResend asking for the live move. A var for tests.
var verifyResendLive = func(sandboxID, newIP, newMac string, refuseIP6 bool) {
	_ = guestSendRaw(sandboxID, withGuestIP6(map[string]any{
		"op": "reconfigure_net", "ip": newIP, "mask": netmaskBits, "gateway": hostGwIP, "iface": "eth0", "mac": newMac, "live_mac": true,
	}, newIP, refuseIP6), 1*time.Second)
}

// logRestoreOneTrip is the one-trip line beside restoreClone TOTAL: what the
// first answer took and what the guest's move did, how the verify passed, and
// when the second answer came (from the request, like first=).
func logRestoreOneTrip(ot *oneTrip, vr fastVerifyResult) {
	m := ot.first.Move
	if m == nil {
		m = &guestMove{}
	}
	steps := make([]string, 0, len(m.StepsUs))
	for _, k := range []string{"mac", "ll", "v4flush", "up", "settle", "ip6", "v4", "route", "garp"} {
		if v, ok := m.StepsUs[k]; ok {
			steps = append(steps, fmt.Sprintf("%s:%d", k, v))
		}
	}
	reseedUs := int64(0)
	if ot.first.Reseed != nil {
		reseedUs = ot.first.Reseed.TookUs
	}
	log.Printf("[perf] %s restoreClone one-trip first=%dms guest_reseed=%dus guest_move=%dus steps=%s live=%t bounced=%t settled=%t ip6_notified=%t link_local=%s garp=%t moved=%t verify=%dms how=%s dials=%d probes=%d resends=%d second=%dms",
		ot.sandboxID, ot.firstTook.Milliseconds(), reseedUs, m.TookUs, strings.Join(steps, ","), m.Live, m.Bounced, m.Settled, m.IP6Notified, m.LinkLocal, m.GARP, ot.moved,
		vr.took.Milliseconds(), vr.how, vr.dials, vr.probes, vr.resends, ot.secondTook.Milliseconds())
}
