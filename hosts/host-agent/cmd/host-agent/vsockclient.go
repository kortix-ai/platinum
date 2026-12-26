package main

// Vsock client — host-side path into the in-VM agent.
//
// Cloud Hypervisor's --vsock cid=N,socket=PATH bridges guest virtio-vsock
// through a unix socket on the host. To reach guest port P:
//   1. connect to PATH (unix socket)
//   2. send "CONNECT <P>\n"
//   3. read "OK <local-port>\n" reply line
//   4. raw byte stream after that, framed-JSON in both directions
//
// All consumers live in the host-agent (snapshot prep, exec, ready-probe,
// file-ops bridge) — the vsockrpc proxy in vsockrpc.go also dials via these
// helpers when the CP forwards an RPC over HTTPS.

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"math/rand/v2"
	"net"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

const guestPort = 18047 // matches invm-agent control port

type guestReq struct {
	Op        string   `json:"op"`
	Cmd       []string `json:"cmd,omitempty"`
	TimeoutMs int      `json:"timeout_ms,omitempty"`
	// Bytes: grow_rootfs_to's target size.
	Bytes int64 `json:"bytes,omitempty"`
	// MaxOutputBytes: the most output exec keeps (invm-agent execcap.go). An
	// agent from before it ignores it.
	MaxOutputBytes int64 `json:"max_output_bytes,omitempty"`
}
type guestResp struct {
	OK            bool            `json:"ok"`
	Stdout        string          `json:"stdout,omitempty"`
	Stderr        string          `json:"stderr,omitempty"`
	ExitCode      int             `json:"exit_code"`
	Error         string          `json:"error,omitempty"`
	Disk          *guestDiskStats `json:"disk,omitempty"`
	FreedBytes    int64           `json:"freed_bytes,omitempty"`
	RuntimeReady  *bool           `json:"runtime_ready,omitempty"`
	RuntimeReason string          `json:"runtime_reason,omitempty"`
	// OutputTooLarge: the command ran, and printed more than MaxOutputBytes.
	OutputTooLarge bool `json:"output_too_large,omitempty"`
}

// guestDiskStats mirrors the diskStats type in invm-agent. Reported by the
// disk_stats op and forwarded to the CP via heartbeat so admins see the
// in-VM rootfs % without having to /exec a df.
type guestDiskStats struct {
	TotalBytes int64 `json:"total_bytes"`
	AvailBytes int64 `json:"avail_bytes"`
	UsedPct    int   `json:"used_pct"`
}

// guestProbe does ONE vsock dial and runs two ops on the same connection (the
// agent's request loop handles sequential ops): a `ping` for LIVENESS and then
// `disk_stats` for the vmDisk data. Liveness MUST use ping, not disk_stats —
// every invm-agent version has answered ping since day 1, whereas disk_stats
// was added later, so older baked agents (in long-running sandboxes) reject it
// with "unknown op" and would be misreported as agent_ready=false even though
// they exec fine. disk_stats stays best-effort: a nil disk just means "no
// fresh disk sample", not "agent dead".
//
// The whole probe (dial, both requests, both replies) runs inside one
// guestProbeBudget, and each reply frame may be at most guestProbeReplyMax.
// Each step used to get a fresh 2 s read deadline (and each write 15 s) and a
// 16 MiB frame, and the heartbeat waits for every probe, eight at a time. The
// dial keeps its 2 s and the ping its 2 s after that, so a guest that passed
// before still passes; only the best-effort disk sample shares what is left.
func guestProbe(sandboxID string) (alive bool, disk *guestDiskStats, runtimeReady *bool, runtimeReason string) {
	deadline := time.Now().Add(guestProbeBudget)
	conn, err := dialGuestForSandbox(sandboxID, guestPort, shorter(guestProbeDialMax, guestProbeBudget))
	if err != nil {
		return false, nil, nil, ""
	}
	defer conn.Close()
	// The caller's deadline, writes included: writeJSON's per-frame bound
	// stands aside for it (guest_conn.go).
	_ = conn.SetDeadline(deadline)
	if writeJSON(conn, guestReq{Op: "ping"}) != nil {
		return false, nil, nil, ""
	}
	var pr guestResp
	if readJSONMax(conn, &pr, time.Until(deadline), guestProbeReplyMax) != nil || !pr.OK {
		return false, nil, nil, ""
	}
	alive = true
	// Runtime-readiness (agent-declared) rides on the ping reply. Older baked
	// agents omit it → nil, which the CP treats as "unknown", never regressing
	// an already-ready sandbox. Additive/backward-compatible.
	runtimeReady = pr.RuntimeReady
	runtimeReason = pr.RuntimeReason
	// Best-effort disk sample on the same conn — failure/absence is non-fatal.
	if writeJSON(conn, guestReq{Op: "disk_stats"}) == nil {
		var dr guestResp
		if readJSONMax(conn, &dr, time.Until(deadline), guestProbeReplyMax) == nil && dr.OK {
			disk = dr.Disk
		}
	}
	return alive, disk, runtimeReady, runtimeReason
}

// guestProbeBudget bounds one guestProbe end to end; guestProbeDialMax is the
// part of it the dial may take. guestProbeReplyMax bounds each reply frame: a
// ping or disk_stats answer is a few hundred bytes.
var guestProbeBudget = 4 * time.Second

const (
	guestProbeDialMax  = 2 * time.Second
	guestProbeReplyMax = 64 << 10
)

// dialGuestVsock dials the in-VM agent via Cloud Hypervisor's vsock unix
// socket using the CONNECT <port>\n handshake. Replaces the prior TCP path
// that left invm-agent reachable from anything on the L2 bridge.
//
// Wire (CH vsock socket protocol):
//
//	host → "CONNECT <port>\n"
//	host ← "OK <peer_port>\n" on success, otherwise the conn closes
//
// After the OK line, raw bytes flow as a normal duplex stream.
//
// Every try stays inside timeout: the connect and the wait for the OK line
// are cut to what is left of it, so a caller's 3 s budget is 3 s and not a
// 2 s CONNECT wait started at 2.9 s. A connect refused with EAGAIN is CH's
// listen backlog full (its vsock thread is not accepting fast enough, or
// the guest is not answering the CONNECTs ahead of it): a transient that
// clears as that queue drains, so it is retried with a growing, jittered
// backoff (vsockBackoff) instead of a 20 ms spin that only adds to the
// queue of every caller dialling the same VM.
func dialGuestVsock(jailDir string, port int, timeout time.Duration) (net.Conn, error) {
	return dialGuestVsockWithPause(jailDir, port, timeout, vsockRetryPause)
}

// Readiness can arrive between CONNECT retries. Its caller uses a shorter
// pause; full listen backlogs still use the ordinary jittered backoff.
func dialGuestVsockWithPause(jailDir string, port int, timeout, retryPause time.Duration) (net.Conn, error) {
	sockPath := filepath.Join(jailDir, "vsock.sock")
	deadline := time.Now().Add(timeout)
	var lastErr error
	tries, full := 0, 0
	for {
		left := time.Until(deadline)
		if left <= 0 {
			break
		}
		tries++
		// Reset per-iteration error so a stale EOF from the previous attempt
		// doesn't poison the success check on a later attempt — caught us once.
		// Verify vsock.sock inside jailDir is a real non-symlink socket before
		// dialing so a compromised VMM cannot redirect host-agent's exec/files/pty
		// connections to a co-resident victim's vsock.sock.
		if err := verifySocketInJail(jailDir, "vsock.sock"); err != nil {
			lastErr = err
			sleepUntil(deadline, retryPause)
			continue
		}
		var iterErr error
		conn, err := net.DialTimeout("unix", sockPath, shorter(time.Second, left))
		if err != nil {
			lastErr = err
			pause := retryPause
			if errors.Is(err, syscall.EAGAIN) {
				full++
				pause = vsockBackoff(full)
			}
			sleepUntil(deadline, pause)
			continue
		}
		if uid := expectedCHUIDForJail(jailDir); uid >= 0 {
			if err := verifyUnixPeerUID(conn, uid); err != nil {
				conn.Close()
				return nil, fmt.Errorf("vsock peer verification failed: %w", err)
			}
		}
		conn.SetDeadline(time.Now().Add(shorter(2*time.Second, time.Until(deadline))))
		if _, err := fmt.Fprintf(conn, "CONNECT %d\n", port); err != nil {
			conn.Close()
			lastErr = err
			sleepUntil(deadline, retryPause)
			continue
		}
		hdr := make([]byte, 0, 32)
		buf := make([]byte, 1)
		for {
			n, err := conn.Read(buf)
			if err != nil {
				iterErr = err
				break
			}
			if n == 0 {
				continue
			}
			if buf[0] == '\n' {
				break
			}
			hdr = append(hdr, buf[0])
			if len(hdr) > 64 {
				iterErr = fmt.Errorf("vsock CONNECT reply too long")
				break
			}
		}
		if iterErr == nil && strings.HasPrefix(string(hdr), "OK ") {
			conn.SetDeadline(time.Time{})
			return &guestConn{Conn: conn}, nil
		}
		conn.Close()
		if iterErr == nil {
			iterErr = fmt.Errorf("vsock CONNECT got %q", string(hdr))
		}
		lastErr = iterErr
		sleepUntil(deadline, retryPause)
	}
	if lastErr == nil {
		lastErr = errors.New("no time left to dial")
	}
	if full > 0 {
		return nil, fmt.Errorf("guest vsock %s :%d unreachable after %s (%d tries, %d with the listen backlog full): %v", sockPath, port, timeout, tries, full, lastErr)
	}
	return nil, fmt.Errorf("guest vsock %s :%d unreachable after %s: %v", sockPath, port, timeout, lastErr)
}

// vsockRetryPause is the pause after a try that failed for any reason but a
// full listen backlog.
const vsockRetryPause = 20 * time.Millisecond

// vsockBackoff is the pause after the n-th connect (from 1) refused with a
// full listen backlog: 10 ms doubling to 320 ms, with up to half again of
// jitter so the callers queued on one VM do not retry in step.
func vsockBackoff(n int) time.Duration {
	d := 320 * time.Millisecond
	if n <= 5 {
		d = 10 * time.Millisecond << (n - 1)
	}
	return d + time.Duration(rand.Int64N(int64(d/2)+1))
}

// sleepUntil sleeps d, or until deadline if that comes first.
func sleepUntil(deadline time.Time, d time.Duration) {
	if d = shorter(d, time.Until(deadline)); d > 0 {
		time.Sleep(d)
	}
}

func shorter(a, b time.Duration) time.Duration {
	if a < b {
		return a
	}
	return b
}

// dialGuestForSandbox is the sandbox-scoped wrapper: looks up the jail dir
// from the in-memory vms map (or falls back to the dataRoot convention if
// the entry was lost in a host-agent restart) and dials the vsock socket.
func dialGuestForSandbox(sandboxID string, port int, timeout time.Duration) (net.Conn, error) {
	return dialGuestForSandboxWithPause(sandboxID, port, timeout, vsockRetryPause)
}

func dialGuestForSandboxWithPause(sandboxID string, port int, timeout, retryPause time.Duration) (net.Conn, error) {
	vmsMu.Lock()
	v, ok := vms[sandboxID]
	vmsMu.Unlock()
	jailDir := filepath.Join(dataRoot, "vms", sandboxID)
	if ok && v.jailDir != "" {
		jailDir = v.jailDir
	}
	return dialGuestVsockWithPause(jailDir, port, timeout, retryPause)
}

func waitForGuestReady(sandboxID string, timeout time.Duration) bool {
	// Retry dial+ping until the budget. A single 3 s ping was far too impatient:
	// on a busy host an 8 GiB guest can vsock-CONNECT (listener up) but not get
	// scheduled to answer the ping within 3 s, so a healthy-but-loaded resume
	// flipped straight to failed-start. Keep probing — a dead guest still fails
	// at the deadline; an alive-but-slow one succeeds the moment it answers.
	t0 := time.Now()
	deadline := t0.Add(timeout)
	var lastErr error
	// Where the wait goes, in host time: how many host→guest dials it took,
	// when the first one got ANY answer from CH (device activated, guest vsock
	// up), and when the ping came back OK. Cold boots on us-east sat at a flat
	// ~720 ms while the guest's own clock said the agent listened at ~0.39 s —
	// this line is what tells a detection lag from a slow boot.
	dials := 0
	var firstAnswer time.Duration
	defer func() {
		log.Printf("[perf] %s guestReadyPoll dials=%d firstAnswer=%dms ready=%dms", sandboxID, dials, firstAnswer.Milliseconds(), time.Since(t0).Milliseconds())
		traceAttempt(sandboxID, dials)
	}()
	for {
		// Fast-fail when CH is already gone. watchCHExit → releaseDeadVM deletes
		// the vms[] entry the instant CH exits (e.g. its vhost-user --fs backend
		// died and took CH with it). Without this we'd keep dialing a socket that
		// can never appear for the FULL timeout — 30 wasted seconds before the
		// caller's boot-retry even gets a turn. Bailing here lets the retry
		// relaunch in ~2s instead of ~32s. (A stalled-but-alive CH — the other
		// failure sub-case — stays tracked, so this doesn't short-circuit it; that
		// one legitimately probes to the deadline then retries.)
		vmsMu.Lock()
		_, tracked := vms[sandboxID]
		vmsMu.Unlock()
		if !tracked {
			log.Printf("[host-agent] guest %s not ready — CH exited during boot (no longer tracked)", sandboxID)
			return false
		}
		dials++
		conn, err := dialGuestForSandboxWithPause(sandboxID, guestPort, 2*time.Second, guestReadyDialPause)
		if err == nil {
			if firstAnswer == 0 {
				firstAnswer = time.Since(t0)
				traceMark(sandboxID, "guest.answer")
			}
			if werr := writeJSON(conn, guestReq{Op: "ping"}); werr == nil {
				var r guestResp
				rerr := readJSONMax(conn, &r, 3*time.Second, guestProbeReplyMax)
				conn.Close()
				if rerr == nil && r.OK {
					// A volume root gets its env and CA now, before anyone
					// is told it is ready (bootenv.go). A failure keeps polling.
					if derr := deliverStagedRunEnv(sandboxID); derr != nil {
						rerr = derr
					} else {
						// Memory plugged at boot above a live-resize floor
						// reaches the guest after its agent is up; the box is
						// ready at the size it asked for (live_resize.go).
						waitBootPlug(sandboxID, time.Until(deadline))
						return true
					}
				}
				lastErr = rerr
			} else {
				conn.Close()
				lastErr = werr
			}
		} else {
			lastErr = err
		}
		if time.Now().After(deadline) {
			log.Printf("[host-agent] guest %s not ready after %s (last: %v)", sandboxID, timeout, lastErr)
			return false
		}
		// Between attempts only: each dial already retries every 5 ms for 2 s,
		// so this pause runs once per 2 s of a slow boot (or after a failed
		// ping). At 250 ms it was up to a quarter second between the guest
		// answering and the host noticing.
		time.Sleep(guestReadyRetryPause)
	}
}

// guestReadyDialPause is the pause between vsock connects while a guest's agent
// is not answering yet: waitForGuestReady's (cold boot, resume) and a warm
// fork's post-restore wait (restoreCloneFrom). The default vsockRetryPause
// (20 ms) is for callers whose guest already answered; on a readiness wait it
// adds up to 20 ms, 10 on average, between the agent answering and the host
// noticing. A connect refused with a full listen backlog still backs off on
// vsockBackoff's schedule, whatever this pause is.
const guestReadyDialPause = 5 * time.Millisecond

// guestReadyRetryPause is waitForGuestReady's pause between dial+ping attempts.
const guestReadyRetryPause = 25 * time.Millisecond

// guestExec runs one command in the guest and waits for it. The guest keeps no
// more output than one reply frame carries (readJSON's bound): without a cap it
// kept all of it, several times over, only for the reply to be refused here.
// Past it the result says output_too_large, for a command that did run.
func guestExec(sandboxID string, cmd []string, timeout time.Duration) (any, error) {
	conn, err := dialGuestForSandbox(sandboxID, guestPort, 5*time.Second)
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	if err := writeJSON(conn, guestReq{Op: "exec", Cmd: cmd, TimeoutMs: int(timeout.Milliseconds()), MaxOutputBytes: defaultReplyBytes}); err != nil {
		return nil, err
	}
	var r guestResp
	if err := readJSON(conn, &r, timeout+3*time.Second); err != nil {
		return nil, err
	}
	out := map[string]any{
		"stdout":    r.Stdout,
		"stderr":    r.Stderr,
		"exit_code": r.ExitCode,
		"error":     r.Error,
	}
	if r.OutputTooLarge {
		out["output_too_large"] = true
	}
	return out, nil
}

func writeJSON(c net.Conn, v any) error {
	b, _ := json.Marshal(v)
	// Never forever on a guest that stopped reading (guest_conn.go).
	defer boundFrameWrite(c, len(b)+4)()
	hdr := make([]byte, 4)
	binary.BigEndian.PutUint32(hdr, uint32(len(b)))
	if _, err := c.Write(hdr); err != nil {
		return err
	}
	_, err := c.Write(b)
	return err
}

func readJSON(c net.Conn, v any, deadline time.Duration) error {
	return readJSONMax(c, v, deadline, 16*1024*1024)
}

// readJSONMax is readJSON with the frame bound the caller's messages need,
// checked before the frame's buffer is allocated. A guest-facing listener
// passes its own small bound: the length prefix is the guest's to choose.
func readJSONMax(c net.Conn, v any, deadline time.Duration, max uint32) error {
	c.SetReadDeadline(time.Now().Add(deadline))
	hdr := make([]byte, 4)
	if _, err := io.ReadFull(c, hdr); err != nil {
		return err
	}
	n := binary.BigEndian.Uint32(hdr)
	if n > max {
		return fmt.Errorf("response too large: %d", n)
	}
	buf := make([]byte, n)
	if _, err := io.ReadFull(c, buf); err != nil {
		return err
	}
	return json.Unmarshal(buf, v)
}
