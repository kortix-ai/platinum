package main

// The life of a build VM: made for one build, gone when it ends.
//
//	reserve   an id, a CID and an address nothing else on this host has
//	disks     the caller puts the build's disks in the VM's jail (build_vm_disks.go)
//	boot      startVMAt, the path every sandbox takes
//	run       one command in the guest: its stdin is the request, its stdout the
//	          build's log, its stderr the result
//	kill      whatever way it ended, and only then
//	collect   the caller takes the finished disk out of the jail
//	remove    jail, TAP and address
//
// One context covers it all. When it ends, so does the VM: nothing in it is asked
// to stop, because what runs in it is the customer's.
//
// All that comes out of the guest is the customer's word. The log and the result
// are bounded here and are text to whoever reads them.

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"log"
	"math/rand/v2"
	"os"
	"path/filepath"
	"runtime"
	"sync/atomic"
	"time"
)

const (
	// The most the guest may say as its result, and the most of its log one poll
	// takes. The guest keeps 256 KiB of each and drops the oldest.
	buildVMResultMax = 256 << 10
	buildVMLogChunk  = 256 << 10

	// How long the guest's agent may be out of reach while its VM lives: a guest
	// that swaps or whose CPUs are all busy still answers in that time.
	buildVMSilence = 60 * time.Second
)

// buildVMPoll is the pause between two looks at the build. A var for the tests.
var buildVMPoll = 250 * time.Millisecond

// buildVMJob is one build, as its VM sees it.
type buildVMJob struct {
	RootDiskGb int
	// Disks makes the build's disks in the jail, before the VM boots.
	Disks func(ctx context.Context, jail string) error
	Cmd   []string
	// Stdin is the command's input, asked for once the disks are there.
	Stdin func() ([]byte, error)
	// Log gets the command's output as it comes.
	Log func([]byte)
	// Collect takes what the build made out of the jail. The VM is dead by then:
	// nothing writes the disks any more. It is called only for a command that
	// ended with 0, with what it said on stderr.
	Collect func(ctx context.Context, jail string, result []byte) error
}

// buildVMExit is a build command that ended with something else than 0.
type buildVMExit struct {
	Code   int
	Result []byte
}

func (e *buildVMExit) Error() string { return fmt.Sprintf("the build ended with exit code %d", e.Code) }

var errBuildVMDied = errors.New("the build's VM stopped before the build ended")

// buildVMOps are this file's ways to the host, replaced in its tests.
var buildVMOps = struct {
	boot  func(id string, cid uint32, ipIdx, rootDiskGb int) error
	ready func(id string) bool
	call  func(id string, req buildVMReq) (buildVMResp, error)
	alive func(id string) bool
	kill  func(id string) (gone bool)
}{
	boot: func(id string, cid uint32, ipIdx, rootDiskGb int) error {
		_, err := startVMAt(id, buildVMCPU(runtime.NumCPU()), buildVMRamGiB()<<10, 0, rootDiskGb, canonicalKernelPath(), buildVMImage(), cid, ipIdx, buildVMEgress())
		return err
	},
	ready: func(id string) bool { return waitForGuestReady(id, guestReadyTimeout()) },
	call:  callBuildVM,
	alive: func(id string) bool {
		vmsMu.Lock()
		defer vmsMu.Unlock()
		return vms[id] != nil
	},
	kill: killBuildVM,
}

// killBuildVM ends a build VM and keeps its jail, which Collect still needs. False
// is a hypervisor that outlived SIGKILL: it may still write the disks.
func killBuildVM(id string) (gone bool) {
	pid := 0
	vmsMu.Lock()
	if v := vms[id]; v != nil && v.cmd != nil && v.cmd.Process != nil {
		pid = v.cmd.Process.Pid
	}
	vmsMu.Unlock()
	stopVMKeepDisk(id)
	return pid == 0 || !procExists(itoa(pid))
}

// buildVMImageVersion is the one builder image this agent boots: what
// infra/build-vm/build-image.sh --version prints for the tree the agent is built
// from (TestBuildVMImageVersion).
const buildVMImageVersion = "d31bdf14f8791989"

func buildVMImage() string {
	return filepath.Join(dataRoot, "builds", "build-vm-"+buildVMImageVersion+".ext4")
}

// buildVMSeq numbers the build VMs of this agent, from a random start. Their CIDs are a
// band of their own, above the control plane's (up to 1,000,100) and below the boot
// tests' (from 10,000,000), so two VMs do not race for one.
var buildVMSeq = func() (n atomic.Uint32) { n.Store(rand.Uint32N(buildVMCids)); return }()

const (
	buildVMFirstCid = 5_000_000
	buildVMCids     = 1_000_000
)

// buildVMAgent tells this agent's build VMs from those of an earlier one, which may
// still be there, and whose jails are deleted while this one builds.
var buildVMAgent = rand.Uint32()

// newBuildVMID: every id has the same length, as a VM's processes are found by
// their jail's path being in their arguments (liveCHPidsForJail): no id may be
// the start of another.
func newBuildVMID() (id string, cid uint32) {
	n := buildVMSeq.Add(1) % buildVMCids
	return fmt.Sprintf("%s%08x-%06d", buildVMPrefix, buildVMAgent, n), buildVMFirstCid + n
}

// runBuildVM runs job in a VM of its own and leaves nothing of it behind.
func runBuildVM(ctx context.Context, job buildVMJob) (err error) {
	if err := ctx.Err(); err != nil {
		return err
	}
	id, cid := newBuildVMID()
	jail := filepath.Join(dataRoot, "vms", id)
	ipIdx, err := takeBuildVMIP()
	if err != nil {
		return fmt.Errorf("build VM: %w", err)
	}
	// The address is this function's until the VM is tracked; from then on whoever
	// ends the VM gives it back (teardownVM, or releaseDeadVM when it died).
	tracked, gone := false, true
	defer func() {
		if !tracked {
			releaseIP(ipIdx)
		} else if gone { // else it was killed already, and lives
			gone = buildVMOps.kill(id)
		}
		if gone {
			_ = os.RemoveAll(jail)
		} else { // the next start of the agent tries again (build_vm_leftovers.go)
			log.Printf("[build-vm] %s does not end: its jail stays", id)
		}
		noteLiveResizeOptOut(id, false)
	}()
	noteLiveResizeOptOut(id, true)

	if err := os.MkdirAll(filepath.Dir(jail), 0o755); err != nil {
		return err
	}
	if err := os.Mkdir(jail, chPerVMPrivateDirPerm()); err != nil {
		return err
	}
	if err := job.Disks(ctx, jail); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := buildVMOps.boot(id, cid, ipIdx, job.RootDiskGb); err != nil {
		tracked = buildVMOps.alive(id)
		return fmt.Errorf("build VM: %w", err)
	}
	tracked = true
	ready := make(chan bool, 1) // a cancel does not wait for the boot
	go func() { ready <- buildVMOps.ready(id) }()
	select {
	case ok := <-ready:
		if !ok {
			return fmt.Errorf("build VM: the guest did not answer within %s", guestReadyTimeout())
		}
	case <-ctx.Done():
		return ctx.Err()
	}
	code, result, err := runInBuildVM(ctx, id, job)
	if err != nil {
		return err
	}
	if code != 0 {
		return &buildVMExit{Code: code, Result: result}
	}
	if gone = buildVMOps.kill(id); !gone {
		return errors.New("build VM: it does not end, so its disks cannot be read")
	}
	return job.Collect(ctx, jail, result)
}

// buildVMReq and buildVMResp are the guest agent's managed processes
// (invm-agent procmgr.go), as far as a build needs them.
type buildVMReq struct {
	Op           string   `json:"op"`
	Cmd          []string `json:"cmd,omitempty"`
	Handle       string   `json:"handle,omitempty"`
	Data         string   `json:"data,omitempty"`
	CloseStdin   bool     `json:"close_stdin,omitempty"`
	Offset       int64    `json:"offset,omitempty"`
	StderrOffset int64    `json:"stderr_offset,omitempty"`
	Limit        int64    `json:"limit,omitempty"`
}

type buildVMResp struct {
	OK            bool   `json:"ok"`
	Error         string `json:"error"`
	Handle        string `json:"handle"`
	Stdout        string `json:"stdout"`
	Stderr        string `json:"stderr"`
	StdoutOffset  int64  `json:"stdout_offset"`
	StderrOffset  int64  `json:"stderr_offset"`
	StdoutDropped int64  `json:"stdout_dropped"`
	Running       *bool  `json:"running"`
	Drained       *bool  `json:"drained"`
	ExitCode      int    `json:"exit_code"`
}

func callBuildVM(id string, req buildVMReq) (r buildVMResp, err error) {
	conn, err := dialGuestForSandbox(id, guestPort, 5*time.Second)
	if err != nil {
		return r, err
	}
	defer conn.Close()
	if err := writeJSON(conn, req); err != nil {
		return r, err
	}
	// Two streams of one chunk each, in base64, and room for the rest.
	err = readJSONMax(conn, &r, 15*time.Second, 2*buildVMLogChunk*4/3+64<<10)
	return r, err
}

// runInBuildVM runs the job's command and follows it to its end.
func runInBuildVM(ctx context.Context, id string, job buildVMJob) (code int, result []byte, err error) {
	// Once, never again on an error: the command may be running.
	do := func(req buildVMReq) (buildVMResp, error) {
		r, err := buildVMOps.call(id, req)
		if err == nil && !r.OK {
			err = errors.New(r.Error)
		}
		if err != nil {
			return r, fmt.Errorf("build VM: %s: %w", req.Op, err)
		}
		return r, nil
	}
	p, err := do(buildVMReq{Op: "proc_start", Cmd: job.Cmd})
	if err != nil {
		return 0, nil, err
	}
	var stdin []byte
	if job.Stdin != nil {
		if stdin, err = job.Stdin(); err != nil {
			return 0, nil, err
		}
	}
	const part = 256 << 10
	for in := stdin; ; in = in[min(part, len(in)):] {
		last := len(in) <= part
		if _, err := do(buildVMReq{Op: "proc_stdin", Handle: p.Handle, CloseStdin: last,
			Data: base64.StdEncoding.EncodeToString(in[:min(part, len(in))])}); err != nil {
			return 0, nil, err
		}
		if last {
			break
		}
	}

	var out, errs int64
	seen := time.Now()
	for {
		r, cerr := buildVMOps.call(id, buildVMReq{Op: "proc_logs", Handle: p.Handle, Offset: out, StderrOffset: errs, Limit: buildVMLogChunk})
		switch {
		case ctx.Err() != nil:
			return 0, nil, ctx.Err()
		case cerr != nil:
			if !buildVMOps.alive(id) {
				return 0, nil, errBuildVMDied
			}
			if time.Since(seen) > buildVMSilence {
				return 0, nil, fmt.Errorf("build VM: no answer from the guest for %s: %w", buildVMSilence, cerr)
			}
		case !r.OK:
			return 0, nil, fmt.Errorf("build VM: proc_logs: %s", r.Error)
		default:
			seen = time.Now()
			if buildVMDiskShort() { // sandboxes come first (disk_reserve.go)
				return 0, nil, errBuildVMDiskFull
			}
			log, _ := base64.StdEncoding.DecodeString(r.Stdout)
			if r.StdoutDropped > 0 {
				log = append([]byte(fmt.Sprintf("\n[%d bytes of output were too fast to follow]\n", r.StdoutDropped)), log...)
			}
			if len(log) > 0 && job.Log != nil {
				job.Log(log)
			}
			said, _ := base64.StdEncoding.DecodeString(r.Stderr)
			if result = append(result, said...); len(result) > buildVMResultMax {
				return 0, nil, errors.New("build VM: the result is too long")
			}
			// The offsets are the guest's to say, so they decide nothing but what is
			// asked for next: a guest that lies loses its own log.
			moved := r.StdoutOffset != out || r.StderrOffset != errs
			out, errs = r.StdoutOffset, r.StderrOffset
			if r.Running != nil && !*r.Running && r.Drained != nil && *r.Drained && len(log) == 0 && len(said) == 0 {
				return r.ExitCode, result, nil
			}
			if moved && len(log)+len(said) >= buildVMLogChunk {
				continue // there is more
			}
		}
		select {
		case <-ctx.Done():
			return 0, nil, ctx.Err()
		case <-time.After(buildVMPoll):
		}
	}
}
