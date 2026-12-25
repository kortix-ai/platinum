package main

// restore_init: a restored clone's whole setup before it is served, in one
// request on the connection the host's readiness dial opened (host-agent
// restore_one_trip.go, flags.restore_one_trip). Until now it was five guest
// requests, each on its own connection (the CRNG reseed, the identity,
// reconfigure_net, the env write and, with flags.restore_net_fast_verify, a
// settle exec), two of them `sh` scripts. Each one waits for this guest's
// vCPU, which a burst of restores on one host keeps busy.
//
// In order, all in this process:
//
//  1. The CRNG reseed (identity.go crngReseed). Nothing else is done unless
//     it was: the host joins the clone to its network only after the first
//     reply says reseeded, so a clone never serves on its template's CRNG.
//  2. The network move, synchronously and without a link bounce
//     (netmove.go), with a gratuitous ARP for the new address once IPv4 is
//     on. reconfigure_net's own requests wait for it (reconfigureNetMu).
//     -> The first reply: the reseed, and the move as the kernel now has it.
//  3. /etc/pt-env, by rename, and the browser guard's kind beside it, as the
//     host's env-write exec did (guestEnvWriteScript).
//  4. The identity (machine-id, SSH host keys), when asked.
//     -> The second reply, with what the identity step found (marker, RSA host
//     key size).
//
// The host attaches the clone's TAP after the first reply and verifies while
// steps 3 and 4 run; it reports the sandbox running only after the second.

import (
	"log"
	"net"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

// restoreInitCap is the agent_info tag of an agent that knows the op.
const restoreInitCap = "restore_init"

// initReport is the second reply's account of steps 3 and 4 (identity's is in
// the reply's reseed field).
type initReport struct {
	EnvWritten bool   `json:"env_written"`
	EnvError   string `json:"env_error,omitempty"`
	Guard      string `json:"guard,omitempty"` // the guard kind recorded
	TookUs     int64  `json:"took_us"`
}

// restoreInitRoot prefixes the env and guard paths: "" in a guest, a fake root
// in tests.
var restoreInitRoot = ""

// Seams for tests: the move, its IPv6 half and the /run/pt mount.
var (
	restoreInitMove = netconfApplyLive
	restoreInitIPv6 = netconf6ReconfigureLive
	mountRunPT      = func(dir string) error {
		return syscall.Mount("pt-run", dir, "tmpfs", 0, "size=16m,mode=0755")
	}
)

// handleRestoreInit runs the op and writes its replies on c: one when the
// reseed or its request failed, else two.
func handleRestoreInit(c net.Conn, r req) error {
	first, ok := restoreInitFirst(r)
	err := writeJSON(c, first)
	// The log after the answer: the agent's output may be a serial console.
	if m := first.Move; m != nil && m.Error != "" {
		log.Printf("[restore_init] move: %s (the host moves this guest the old way)", m.Error)
	} else if m != nil {
		log.Printf("[restore_init] reseeded in %dus, moved in %dus: mac %s live=%t bounced=%t link-local=%s garp=%t",
			first.Reseed.TookUs, m.TookUs, m.MAC, m.Live, m.Bounced, m.LinkLocal, m.GARP)
	}
	if err != nil || !ok {
		return err
	}
	return writeJSON(c, restoreInitSecond(r))
}

// restoreInitFirst is steps 1 and 2: the reseed and the move. ok: the reseed
// happened and the second half follows. A move that failed is reported in
// Move.Error with OK true: the clone is reseeded, and the host moves it the
// old way.
func restoreInitFirst(r req) (out resp, ok bool) {
	t0 := time.Now()
	iface, mask, bad := netReqValid(r)
	if bad != "" {
		return resp{OK: false, Error: "restore_init: " + bad}, false
	}
	if err := crngReseed(r.Entropy); err != nil {
		return resp{OK: false, Error: "reseed: " + err.Error(), Reseed: &reseedResult{}}, false
	}
	res := &reseedResult{Reseeded: true, TookUs: time.Since(t0).Microseconds()}
	reconfigureNetMu.Lock()
	move, _ := restoreInitMove(iface, r.IP, mask, r.Gateway, r.Mac, func() { restoreInitIPv6(iface, r) })
	reconfigureNetMu.Unlock()
	return resp{OK: true, Reseed: res, Move: &move}, true
}

// restoreInitSecond is steps 3 and 4: the env file, the guard kind and the
// identity. Each reports what it could not do; none undoes the first reply.
func restoreInitSecond(r req) resp {
	t0 := time.Now()
	ini := &initReport{}
	if len(r.EnvFile) > 0 {
		if err := writeEnvFile(r.EnvFile); err != nil {
			ini.EnvError = err.Error()
		} else {
			ini.EnvWritten = true
			if r.GuardKind == "browser" && recordGuardKind(r.GuardKind) == nil {
				ini.Guard = r.GuardKind
			}
		}
	}
	res := &reseedResult{Reseeded: true}
	// What the identity step finds, before it changes it: the host brings a
	// pre-generated RSA host key to the next restore of an image that has one.
	res.Marker, res.RSAHostBits = identityFacts()
	if r.Identity != "" {
		t1 := time.Now()
		if err := applyIdentity(res, r.Identity, r.NewIdentity, r.SSHHostKeys); err != nil {
			res.Warnings = append(res.Warnings, "identity: "+err.Error())
		}
		res.TookUs = time.Since(t1).Microseconds()
	}
	ini.TookUs = time.Since(t0).Microseconds()
	return resp{OK: true, Reseed: res, Init: ini}
}

// writeEnvFile lands body at /etc/pt-env through a temp file and a rename: a
// restored browser's guest reads the file while it is written, and a
// truncate-then-write gave it a torn file (the env exec's reason, e2e
// 2026-12-03). The mode is the shell redirect's (0666 under the umask). A
// failed write removes its temp file: it holds the env.
func writeEnvFile(body []byte) error {
	p := restoreInitRoot + "/etc/pt-env"
	tmp := p + ".new"
	if err := os.WriteFile(tmp, body, 0o666); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, p); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

// recordGuardKind writes kind to /run/pt/guard.kind on its tmpfs, mounting it
// when it is not there (host-agent guestRunTmpfs, guestEnvGuardKind).
func recordGuardKind(kind string) error {
	dir := restoreInitRoot + "/run/pt"
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	if m, err := os.ReadFile("/proc/mounts"); err != nil || !strings.Contains(string(m), " /run/pt tmpfs ") {
		if restoreInitRoot == "" {
			_ = mountRunPT(dir)
		}
	}
	return os.WriteFile(filepath.Join(dir, "guard.kind"), []byte(kind+"\n"), 0o644)
}
