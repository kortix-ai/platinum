package main

// `pt vol commit|pull|status [path]` and `pt vol wait COMMIT [path]` inside a
// sandbox.
//
// The agent binary is multicall: invoked as `pt-vol`, or as `pt vol …`, it is
// this small client instead of the agent. It maps a path to the volume disk
// that holds it (stat → dev_t → /sys/dev/block/M:m/serial), then asks the host
// over vsock (CID 2, port 18049) to commit, pull or report on that disk, and
// waits for the answer. The host knows which VM a connection came from, so the
// serial is the only thing the guest has to name; it never sees a hash.
//
// Commit returns only once the commit is durable (and merged, when it had to
// queue behind another writer), and prints the head that holds it. Wait
// returns once this mount shows a head containing COMMIT (another sandbox's
// commit, handed over), or exits 5 after --timeout seconds (default 30).
// Exit codes: 0 ok, 2 busy, 3 failed, 4 not a volume, 5 timed out. 1 is a
// usage error.
//
// --timeout on a commit or pull asks the host for that long instead of its
// default (5 minutes); a host agent older than this helper ignores it and
// keeps the default, which the helper notes on a failure. The host waits out
// its volume daemon being away (a restart or a handoff). A request that lost
// its connection to the host is sent again with backoff for up to two
// minutes, except a pull that reached the host.

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/mdlayher/vsock"
	"golang.org/x/sys/unix"
)

// Guest→host port for volume requests. CH forwards a guest connect to host CID
// 2 on this port to the unix socket "<vsock socket>_18049" on the host.
const volHelperPort = 18049

const (
	volHelperBin       = "/usr/local/bin/pt-vol"
	volHelperCLI       = "/usr/local/bin/pt"
	volInSandboxMarker = "/run/platinum/in-sandbox"
)

const (
	volExitOK      = 0
	volExitUsage   = 1
	volExitBusy    = 2
	volExitFailed  = 3
	volExitNotAVol = 4
	volExitTimeout = 5
	volBusyWording = "there are open files preventing the operation"
	volHelperUsage = "usage: pt vol commit|pull [--json] [--timeout SECONDS] [path]\n       pt vol status [--json] [path]\n       pt vol wait [--json] [--timeout SECONDS] COMMIT [path]"
)

type volHelperReq struct {
	Op        string `json:"op"`
	Serial    string `json:"serial"`
	Commit    string `json:"commit,omitempty"`
	TimeoutMs int64  `json:"timeout_ms,omitempty"`
}

type volPathReason struct {
	Path   string `json:"path"`
	Reason string `json:"reason"`
}

type volHelperResp struct {
	OK           bool            `json:"ok"`
	CommitID     string          `json:"commit_id,omitempty"`
	Outcome      string          `json:"outcome,omitempty"`
	HeadCommitID string          `json:"head_commit_id,omitempty"`
	Overwritten  []volPathReason `json:"overwritten,omitempty"`
	Skipped      []volPathReason `json:"skipped,omitempty"`
	Error        string          `json:"error,omitempty"`
	Code         string          `json:"code,omitempty"`
	Retryable    bool            `json:"retryable,omitempty"`
	TimeoutMs    int64           `json:"timeout_ms,omitempty"`
	Holders      []holder        `json:"holders,omitempty"`
}

// volHelperArgs decides whether this invocation is the helper and returns its
// arguments. PID 1 boot arguments never look like either form.
func volHelperArgs(argv []string) ([]string, bool) {
	if len(argv) == 0 {
		return nil, false
	}
	switch filepath.Base(argv[0]) {
	case "pt-vol":
		return append([]string{}, argv[1:]...), true
	case "pt":
		if len(argv) > 1 && (argv[1] == "vol" || argv[1] == "volume") {
			return append([]string{}, argv[2:]...), true
		}
		// `pt` is linked to this binary only where the image has no real CLI.
		// Anything but `pt vol` must stop here: falling through would boot a
		// second agent, which reconfigures the network on its way to failing.
		return nil, true
	}
	return nil, false
}

func maybeRunVolHelper() {
	args, ok := volHelperArgs(os.Args)
	if !ok {
		return
	}
	os.Exit(runVolHelper(args, os.Stdout, os.Stderr))
}

func runVolHelper(args []string, stdout, stderr io.Writer) int {
	if args == nil {
		fmt.Fprintln(stderr, "only `pt vol` is available inside this sandbox\n"+volHelperUsage)
		return volExitUsage
	}
	if len(args) > 0 && args[0] == volAwaitVerb { // the image's launcher, volwait.go
		return runVolAwait(args[1:], stderr)
	}
	var op, path, commit string
	asJSON := false
	timeout, timeoutSet := 30*time.Second, false
	for i := 0; i < len(args); i++ {
		a := args[i]
		switch {
		case a == "--json":
			asJSON = true
		case a == "-h" || a == "--help":
			fmt.Fprintln(stdout, volHelperUsage)
			return volExitOK
		case a == "--timeout" || strings.HasPrefix(a, "--timeout="):
			v := strings.TrimPrefix(a, "--timeout=")
			if a == "--timeout" {
				if i+1 >= len(args) {
					fmt.Fprintln(stderr, volHelperUsage)
					return volExitUsage
				}
				i++
				v = args[i]
			}
			secs, err := strconv.ParseFloat(v, 64)
			if err != nil || secs < 0 {
				fmt.Fprintln(stderr, "pt vol: --timeout is a number of seconds")
				return volExitUsage
			}
			timeout, timeoutSet = time.Duration(secs*float64(time.Second)), true
		case op == "":
			op = a
		case op == "wait" && commit == "":
			commit = a
		case path == "":
			path = a
		default:
			fmt.Fprintln(stderr, volHelperUsage)
			return volExitUsage
		}
	}
	switch op {
	case "commit", "pull", "status":
	case "wait":
		if commit == "" {
			fmt.Fprintln(stderr, volHelperUsage)
			return volExitUsage
		}
	default:
		fmt.Fprintln(stderr, volHelperUsage)
		return volExitUsage
	}
	if path == "" {
		path = "."
	}

	serial, err := volSerialForPath(path)
	if err != nil {
		fmt.Fprintf(stderr, "pt vol %s: %v\n", op, err)
		return volExitNotAVol
	}
	// Let go of the caller's cwd before asking: a pull scans the volume for
	// holders, and this process sitting in `cd /data` would count as one.
	_ = os.Chdir("/")

	req := volHelperReq{Op: "vol." + op, Serial: serial}
	switch {
	case op == "wait":
		req.Commit, req.TimeoutMs = commit, max(timeout.Milliseconds(), 1)
	case timeoutSet && (op == "commit" || op == "pull"):
		req.TimeoutMs = max(timeout.Milliseconds(), 1)
	}
	window := volHelperRetryWindow
	if op == "wait" && timeout < window {
		window = timeout
	}
	out, err := volHelperRetry(req, volHelperCall, window)
	if err != nil {
		fmt.Fprintf(stderr, "pt vol %s: %v\n", op, err)
		return volExitFailed
	}
	if asJSON {
		b, _ := json.Marshal(out)
		fmt.Fprintln(stdout, string(b))
	}
	if !out.OK && !asJSON && timeoutSet && (op == "commit" || op == "pull") && out.TimeoutMs == 0 {
		fmt.Fprintf(stderr, "pt vol %s: note: this host does not take --timeout; the request ran under its 5-minute default\n", op)
	}
	if !out.OK {
		if out.Code == "volume_busy" || out.Code == "busy" || out.Error == "busy" {
			if !asJSON {
				fmt.Fprintf(stderr, "pt vol %s: %s\n", op, volBusyWording)
				for _, h := range out.Holders {
					fmt.Fprintf(stderr, "  pid %d (%s) %s %s\n", h.Pid, h.Comm, h.Kind, h.Path)
				}
			}
			return volExitBusy
		}
		if out.Code == "wait_timeout" {
			if !asJSON {
				fmt.Fprintf(stderr, "pt vol wait: %s is not applied here after %s\n", commit, timeout)
			}
			return volExitTimeout
		}
		if out.Code == "not_a_volume" {
			if !asJSON {
				fmt.Fprintf(stderr, "pt vol %s: %s is not on a volume\n", op, path)
			}
			return volExitNotAVol
		}
		if !asJSON {
			msg := out.Error
			if out.Code != "" && out.Code != msg {
				msg = out.Code + ": " + msg
			}
			fmt.Fprintf(stderr, "pt vol %s: %s\n", op, msg)
		}
		return volExitFailed
	}
	if !asJSON {
		printVolResult(stdout, op, out)
	}
	return volExitOK
}

func printVolResult(w io.Writer, op string, r volHelperResp) {
	if r.Outcome != "" {
		fmt.Fprintf(w, "%s: %s", op, r.Outcome)
		if r.CommitID != "" {
			fmt.Fprintf(w, " %s", r.CommitID)
		}
		fmt.Fprintln(w)
	}
	if op == "wait" {
		fmt.Fprintf(w, "applied: %s\n", r.CommitID)
	}
	if r.HeadCommitID != "" {
		fmt.Fprintf(w, "head: %s\n", r.HeadCommitID)
	}
	for _, o := range r.Overwritten {
		fmt.Fprintf(w, "overwritten %s (%s)\n", o.Path, o.Reason)
	}
	for _, s := range r.Skipped {
		fmt.Fprintf(w, "skipped %s (%s)\n", s.Path, s.Reason)
	}
}

// volSerialForPath finds the volume disk that holds path. Any path on the
// volume works, not only its mount point.
func volSerialForPath(path string) (string, error) {
	var st unix.Stat_t
	if err := unix.Stat(path, &st); err != nil {
		return "", err
	}
	dev := uint64(st.Dev)
	serial := readSerial(fmt.Sprintf("/sys/dev/block/%d:%d", unix.Major(dev), unix.Minor(dev)))
	if !isVolSerial(serial) {
		return "", fmt.Errorf("%s is not on a volume", path)
	}
	return serial, nil
}

// volHelperCall sends one request and waits for its one reply. No deadline:
// a commit waits for durability and, when queued, for a merge, and the host
// bounds that itself; an interrupted helper just closes the connection.
func volHelperCall(r volHelperReq) (volHelperResp, error) {
	c, err := vsock.Dial(vsock.Host, volHelperPort, nil)
	if err != nil {
		return volHelperResp{}, volNotSentError{err}
	}
	defer c.Close()
	if err := writeJSON(c, r); err != nil {
		return volHelperResp{}, fmt.Errorf("send: %w", err)
	}
	var out volHelperResp
	if err := readJSON(c, &out, 0); err != nil {
		return volHelperResp{}, fmt.Errorf("read reply: %w", err)
	}
	return out, nil
}

// volHelperRetryWindow bounds how long a request is sent again after its
// connection to the host was lost (the host agent restarting), counted from
// the first loss, so a commit that ran for minutes before it gets the whole
// window too.
const volHelperRetryWindow = 2 * time.Minute

var volHelperBackoffMin = 500 * time.Millisecond

// volNotSentError: the request never reached the host (the connection to it
// could not be made).
type volNotSentError struct{ err error }

func (e volNotSentError) Error() string { return "connect to host: " + e.err.Error() }
func (e volNotSentError) Unwrap() error { return e.err }

// volHelperRetry sends r with call until it gets an answer, rate limiting
// aside, or window has passed since the connection was first lost. A commit
// sent again holds every write the lost one would have, and a status or a
// wait asked again answers the same question. A pull is sent again only when
// it never reached the host: one whose connection broke may still be
// unmounting and remounting the guest's filesystem. An answer the host calls
// retryable is not sent again: the host already waited out its daemon.
// The last answer (or error) is the one returned.
func volHelperRetry(r volHelperReq, call func(volHelperReq) (volHelperResp, error), window time.Duration) (volHelperResp, error) {
	var first time.Time
	backoff := volHelperBackoffMin
	for {
		out, err := call(r)
		var notSent volNotSentError
		retry := (err == nil && !out.OK && out.Code == "rate_limited") ||
			(err != nil && (r.Op != "vol.pull" || errors.As(err, &notSent)))
		if !retry {
			return out, err
		}
		if first.IsZero() {
			first = time.Now()
		}
		if time.Since(first)+backoff > window {
			return out, err
		}
		time.Sleep(backoff)
		if backoff *= 2; backoff > 8*time.Second {
			backoff = 8 * time.Second
		}
	}
}

// installVolHelper links the helper names to this binary and drops the marker
// the full CLI checks to know it runs inside a sandbox. Best effort: an image
// with a read-only /usr/local only loses the shortcut, not the volume.
func installVolHelper() {
	if err := os.MkdirAll(filepath.Dir(volInSandboxMarker), 0o755); err == nil {
		if _, err := os.Stat(volInSandboxMarker); os.IsNotExist(err) {
			_ = os.WriteFile(volInSandboxMarker, nil, 0o644)
		}
	}
	self, err := agentInstallPath()
	if err != nil || !strings.HasPrefix(self, "/") {
		return
	}
	if err := os.MkdirAll(filepath.Dir(volHelperBin), 0o755); err != nil {
		return
	}
	// pt-vol is ours: point it at this binary even if something older is there.
	if cur, err := os.Readlink(volHelperBin); err != nil || cur != self {
		tmp := volHelperBin + ".pt-tmp"
		_ = os.Remove(tmp)
		if err := os.Symlink(self, tmp); err == nil {
			if err := os.Rename(tmp, volHelperBin); err != nil {
				_ = os.Remove(tmp)
			}
		}
	}
	// pt belongs to the full CLI when the image ships it. Only a free name is taken.
	if _, err := os.Lstat(volHelperCLI); os.IsNotExist(err) {
		_ = os.Symlink(self, volHelperCLI)
	}
}
