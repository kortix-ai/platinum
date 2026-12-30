package main

// The life of a build VM: made for one build, gone when it ends.
//
//	reserve   the host's place for a build VM, and an id, a CID and an address that
//	          nothing else on this host has
//	disks     the caller puts the build's disks in the VM's jail (build_vm_disks.go)
//	boot      startVMAt, the path every sandbox takes
//	run       one command in the guest: its stdin is the request, its stdout the
//	          build's log, its stderr the result
//	kill      whatever way it ended, and only then
//	collect   the caller takes the finished disk out of the jail
//	remove    jail, TAP and address, and last the place
//
// One context covers it all, and it ends too when the host runs short of disk
// (watchBuildVMDisk). When it ends, so does the VM: nothing in it is asked to stop,
// because what runs in it is the customer's.
//
// One goroutine does all of it, so it is all undone once, however late a step comes
// back (runBuildVM).
//
// All that comes out of the guest is the customer's word. The log and the result
// are bounded here and are text to whoever reads them.

import (
	"cmp"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"log"
	"math/rand/v2"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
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

// Vars for the tests.
var (
	// The pause between two looks at the build.
	buildVMPoll = 250 * time.Millisecond
	// How long a build that is over waits for its VM to be gone. Most take a quarter of
	// a second; a boot that hangs ends later, without the build.
	buildVMLetGo = 5 * time.Second
	// The pause between two tries to end a VM that outlived SIGKILL.
	buildVMEndAgain = 5 * time.Second
	// How long a build waits for the VM of the one before it to be gone.
	buildVMPlaceWait = time.Minute
)

// buildVMPlaces is the room for the VMs themselves. A build's slot goes back when the
// build is over; its VM's memory only when the VM is gone, which can be later.
var buildVMPlaces = make(chan struct{}, buildVMSlots)

func takeBuildVMPlace(ctx context.Context) error {
	select {
	case buildVMPlaces <- struct{}{}:
		return nil
	case <-ctx.Done():
		return context.Cause(ctx)
	case <-time.After(buildVMPlaceWait):
		return errors.New("build VM: the VM of an earlier build has not ended yet")
	}
}

// buildVMJob is one build, as its VM sees it. Its functions run one at a time and never
// after runBuildVM returned, so each must end soon after its context does.
type buildVMJob struct {
	RootDiskGb int
	// Disks makes the build's disks in the jail, before the VM boots.
	Disks func(ctx context.Context, jail string) error
	Cmd   []string
	// Stdin is the command's input, asked for once the command runs.
	Stdin func(ctx context.Context) ([]byte, error)
	// Log gets the command's output as it comes. It must not block.
	Log func([]byte)
	// Collect takes what the build made out of the jail. The VM is dead by then:
	// nothing writes the disks any more. It is called only for a command that
	// ended with 0, with all it said on stderr, and never after a cancel.
	Collect func(ctx context.Context, jail string, result []byte) error
}

// buildVMExit is a build command that ended with something else than 0, or that did not
// say it worked.
type buildVMExit struct {
	Code   int
	Result []byte
}

func (e *buildVMExit) Error() string {
	if e.Code == 0 {
		return "the build ended without its result"
	}
	return fmt.Sprintf("the build ended with exit code %d", e.Code)
}

var errBuildVMDied = errors.New("the build's VM stopped before the build ended")

// buildVMOps are this file's ways to the host, replaced in its tests.
var buildVMOps = struct {
	boot  func(id string, cid uint32, ipIdx, rootDiskGb int) error
	ready func(id string) bool
	call  func(ctx context.Context, id string, req buildVMReq) (buildVMResp, error)
	alive func(id string) bool
	proc  func(id string) buildVMProc
	kill  func(id string, proc buildVMProc) (gone bool)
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
	proc: buildVMProcOf,
	kill: killBuildVM,
}

// buildVMProc is the hypervisor of a build VM: its pid, and when that process started, as
// a pid is used again. The zero value is one that is not known.
type buildVMProc struct {
	pid   int
	start uint64
}

// buildVMProcOf looks the hypervisor up while the VM is there to be asked. Later its pid
// is all that finds it: a VM leaves vms before its process ends (teardownVM), and a
// process inside its own exit shows no arguments any more (scanCHProcs).
func buildVMProcOf(id string) buildVMProc {
	pid := 0
	vmsMu.Lock()
	if v := vms[id]; v != nil && v.cmd != nil && v.cmd.Process != nil {
		pid = v.cmd.Process.Pid
	}
	vmsMu.Unlock()
	if pid == 0 {
		procs, _ := scanCHProcs()
		pid = procs[filepath.Join(dataRoot, "vms", id, "api.sock")]
	}
	if pid == 0 {
		return buildVMProc{}
	}
	return buildVMProc{pid: pid, start: volStartTime(pid)}
}

// lives: the process is there, in whatever state.
func (p buildVMProc) lives() bool {
	if p.pid == 0 || !procExists(itoa(p.pid)) {
		return false
	}
	now := volStartTime(p.pid)
	return now == 0 || p.start == 0 || now == p.start // unread is no proof
}

// buildVMKillWait bounds one try to end a build VM. A var for the tests.
var buildVMKillWait = 3 * time.Second

// killBuildVM ends a build VM and keeps its jail, which Collect still needs. False is a
// hypervisor that outlived SIGKILL, or a /proc that does not say: it may still write the
// disks.
func killBuildVM(id string, proc buildVMProc) (gone bool) {
	stopVMKeepDisk(id)
	sock := filepath.Join(dataRoot, "vms", id, "api.sock")
	for deadline := time.Now().Add(buildVMKillWait); ; time.Sleep(50 * time.Millisecond) {
		procs, ok := scanCHProcs()
		pid := procs[sock]
		if ok && pid == 0 && !proc.lives() {
			return true
		}
		if pid > 0 {
			_ = killPid(pid)
		}
		if time.Now().After(deadline) {
			return false
		}
	}
}

// buildVMCidsInUse is the CIDs of the build VMs that have a jail. A jail goes only when
// its VM is gone, so this knows a VM of an earlier agent that did not end too. The end of
// a jail's name says the CID (newBuildVMID).
func buildVMCidsInUse() (map[uint32]bool, error) {
	jails, err := os.ReadDir(filepath.Join(dataRoot, "vms"))
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, fmt.Errorf("build VM: which CIDs are taken is not known: %w", err)
	}
	cids := map[uint32]bool{}
	for _, jail := range jails {
		if name := jail.Name(); isBuildVM(name) {
			if n, err := strconv.ParseUint(name[strings.LastIndexByte(name, '-')+1:], 10, 32); err == nil {
				cids[buildVMFirstCid+uint32(n)] = true
			}
		}
	}
	return cids, nil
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

// buildVMRun is one VM on its way from its reservation to its end.
type buildVMRun struct {
	id, jail string
	ipIdx    int
	made     bool // the jail is this run's
	booted   bool // there may be a hypervisor
	tracked  bool // whoever ends the VM gives the address back (teardownVM, releaseDeadVM)
	proc     buildVMProc

	job  buildVMJob
	mine sync.Mutex // held while a function of the job runs
}

// ask runs one of the job's functions, unless the build is over. So once ctx has ended,
// who gets the lock knows that none runs, and none will.
func (v *buildVMRun) ask(ctx context.Context, f func() error) error {
	v.mine.Lock()
	defer v.mine.Unlock()
	if ctx.Err() != nil {
		return context.Cause(ctx)
	}
	return f()
}

// runBuildVM runs job in a VM of its own and leaves nothing of it behind. It returns
// within buildVMLetGo of the end of ctx: a boot cannot be interrupted, so one that is
// late is ended when it comes back, and only then is there a place for the next VM.
func runBuildVM(ctx context.Context, job buildVMJob) error {
	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	if ctx.Err() != nil {
		return context.Cause(ctx)
	}
	if err := takeBuildVMPlace(ctx); err != nil {
		return err
	}
	go watchBuildVMDisk(ctx, cancel, buildVMDiskLook, buildVMDiskShort)

	v := &buildVMRun{job: job}
	ended := make(chan error, 1)
	go func() {
		defer guard("build_vm")
		err := v.build(ctx)
		gone := v.end()
		if gone {
			<-buildVMPlaces
		}
		ended <- err
		if gone {
			return
		}
		captureErr(errors.New("a build VM outlived SIGKILL: this host builds nothing until it is gone"), "build_vm.end", map[string]string{"vm": v.id})
		for !v.end() {
			time.Sleep(buildVMEndAgain)
		}
		log.Printf("[build-vm] %s is gone at last", v.id)
		<-buildVMPlaces
	}()

	var err error
	select {
	case err = <-ended:
	case <-ctx.Done():
		select {
		case err = <-ended:
		case <-time.After(buildVMLetGo):
			v.mine.Lock()
			defer v.mine.Unlock()
			log.Printf("[build-vm] a build is over (%v), and its VM is not gone yet", context.Cause(ctx))
			return context.Cause(ctx)
		}
	}
	if err != nil && ctx.Err() != nil {
		return context.Cause(ctx) // and not what it broke
	}
	return err
}

// build is the life of the VM up to Collect; end is the rest of it.
func (v *buildVMRun) build(ctx context.Context) (err error) {
	if buildVMDiskShort() {
		return errBuildVMDiskFull
	}
	taken, err := buildVMCidsInUse()
	if err != nil {
		return err
	}
	id, cid := newBuildVMID()
	for taken[cid] {
		id, cid = newBuildVMID()
	}
	v.id, v.jail = id, filepath.Join(dataRoot, "vms", id)
	if v.ipIdx, err = takeBuildVMIP(); err != nil {
		return fmt.Errorf("build VM: %w", err)
	}
	noteLiveResizeOptOut(v.id, true)
	if err := os.MkdirAll(filepath.Dir(v.jail), 0o755); err != nil {
		return err
	}
	if err := os.Mkdir(v.jail, chPerVMPrivateDirPerm()); err != nil {
		return err
	}
	v.made = true
	if err := v.ask(ctx, func() error { return v.job.Disks(ctx, v.jail) }); err != nil {
		return err
	}
	if ctx.Err() != nil {
		return context.Cause(ctx)
	}
	v.booted = true
	err = buildVMOps.boot(v.id, cid, v.ipIdx, v.job.RootDiskGb)
	v.proc = buildVMOps.proc(v.id)
	if err != nil {
		v.tracked = buildVMOps.alive(v.id)
		return fmt.Errorf("build VM: %w", err)
	}
	v.tracked = true
	if ctx.Err() != nil {
		return context.Cause(ctx)
	}
	ready := make(chan bool, 1) // a cancel does not wait for the guest
	go func() { ready <- buildVMOps.ready(v.id) }()
	select {
	case ok := <-ready:
		if !ok {
			return fmt.Errorf("build VM: the guest did not answer within %s", guestReadyTimeout())
		}
	case <-ctx.Done():
		return context.Cause(ctx)
	}
	code, result, err := v.follow(ctx)
	if err != nil {
		return err
	}
	if code != 0 {
		return &buildVMExit{Code: code, Result: result}
	}
	if !buildVMOps.kill(v.id, v.proc) {
		return errors.New("build VM: it does not end, so its disks cannot be read")
	}
	// What Collect took counts only if ctx is still there when it returns. A cancel
	// after that, while the VM is cleared away, is too late: the build is a success.
	return cmp.Or(v.ask(ctx, func() error { return v.job.Collect(ctx, v.jail, result) }), context.Cause(ctx))
}

// end removes what there is of the VM. False is a VM that does not end: then all of it
// stays, to be ended again. The next start of the agent tries too (build_vm_leftovers.go).
func (v *buildVMRun) end() bool {
	if v.booted && !buildVMOps.kill(v.id, v.proc) {
		return false
	}
	if v.tracked {
		giveBackHeldIP(v.ipIdx)
	} else if v.ipIdx > 0 {
		releaseIP(v.ipIdx)
	}
	if v.made {
		_ = os.RemoveAll(v.jail)
	}
	noteLiveResizeOptOut(v.id, false)
	return true
}

// watchBuildVMDisk ends a build when the host runs short of disk: sandboxes come first
// (disk_reserve.go). It has a clock of its own, as neither the guest nor a slow step may
// decide when the host looks.
func watchBuildVMDisk(ctx context.Context, end context.CancelCauseFunc, every time.Duration, short func() bool) {
	defer guard("build_vm_disk")
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			if short() {
				end(errBuildVMDiskFull)
				return
			}
		}
	}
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
	StderrDropped int64  `json:"stderr_dropped"`
	Running       *bool  `json:"running"`
	Drained       *bool  `json:"drained"`
	ExitCode      int    `json:"exit_code"`
}

func callBuildVM(ctx context.Context, id string, req buildVMReq) (r buildVMResp, err error) {
	conn, err := dialGuestForSandbox(id, guestPort, 5*time.Second)
	if err != nil {
		return r, err
	}
	defer conn.Close()
	defer context.AfterFunc(ctx, func() { _ = conn.Close() })()
	if err := writeJSON(conn, req); err != nil {
		return r, err
	}
	// Two streams of one chunk each, in base64, and room for the rest.
	err = readJSONMax(conn, &r, 15*time.Second, 2*buildVMLogChunk*4/3+64<<10)
	return r, err
}

// follow runs the job's command and follows it to its end.
func (v *buildVMRun) follow(ctx context.Context) (code int, result []byte, err error) {
	// Once, never again on an error: the command may be running.
	do := func(req buildVMReq) (buildVMResp, error) {
		r, err := buildVMOps.call(ctx, v.id, req)
		if ctx.Err() != nil {
			return r, context.Cause(ctx)
		}
		if err == nil && !r.OK {
			err = errors.New(r.Error)
		}
		if err != nil {
			return r, fmt.Errorf("build VM: %s: %w", req.Op, err)
		}
		return r, nil
	}
	p, err := do(buildVMReq{Op: "proc_start", Cmd: v.job.Cmd})
	if err != nil {
		return 0, nil, err
	}
	var stdin []byte
	if v.job.Stdin != nil {
		if err := v.ask(ctx, func() (err error) { stdin, err = v.job.Stdin(ctx); return cmp.Or(err, context.Cause(ctx)) }); err != nil {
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
		r, cerr := buildVMOps.call(ctx, v.id, buildVMReq{Op: "proc_logs", Handle: p.Handle, Offset: out, StderrOffset: errs, Limit: buildVMLogChunk})
		switch {
		case ctx.Err() != nil:
			return 0, nil, context.Cause(ctx)
		case cerr != nil:
			if !buildVMOps.alive(v.id) {
				return 0, nil, errBuildVMDied
			}
			if time.Since(seen) > buildVMSilence {
				return 0, nil, fmt.Errorf("build VM: no answer from the guest for %s: %w", buildVMSilence, cerr)
			}
		case !r.OK:
			return 0, nil, fmt.Errorf("build VM: proc_logs: %s", r.Error)
		default:
			seen = time.Now()
			log, _ := base64.StdEncoding.DecodeString(r.Stdout)
			if r.StdoutDropped > 0 {
				log = append([]byte(fmt.Sprintf("\n[%d bytes of output were too fast to follow]\n", r.StdoutDropped)), log...)
			}
			if len(log) > 0 && v.job.Log != nil {
				_ = v.ask(ctx, func() error { v.job.Log(log); return nil })
			}
			// A log may have a hole, a result may not.
			said, err := base64.StdEncoding.DecodeString(r.Stderr)
			if err != nil || r.StderrDropped != 0 {
				return 0, nil, fmt.Errorf("build VM: the result is not whole: %d bytes dropped, %v", r.StderrDropped, err)
			}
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
			return 0, nil, context.Cause(ctx)
		case <-time.After(buildVMPoll):
		}
	}
}
