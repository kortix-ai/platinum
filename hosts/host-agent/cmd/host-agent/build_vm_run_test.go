package main

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

func TestBuildVMImageVersion(t *testing.T) {
	out, err := exec.Command("bash", "../../../../infra/build-vm/build-image.sh", "--version").Output()
	if err != nil || strings.TrimSpace(string(out)) != buildVMImageVersion {
		t.Fatalf("infra/build-vm is version %q (%v), buildVMImageVersion is %s: they change together", out, err, buildVMImageVersion)
	}
}

// fakeBuildVM is a host whose build VMs run nothing: what they answer is the
// test's.
type fakeBuildVM struct {
	mu             sync.Mutex
	booted, killed []string
	alive          bool
	immortal       bool
	short          atomic.Bool // of disk
	cids           map[uint32]bool
	stdin          string
	boot           func() error
	ready          func() bool
	logs           func(req buildVMReq) (buildVMResp, error)
}

// noBuildVMLeft waits for the place of the VM, which is free when nothing is left.
func noBuildVMLeft(t *testing.T) {
	t.Helper()
	select {
	case buildVMPlaces <- struct{}{}:
		<-buildVMPlaces
	case <-time.After(5 * time.Second):
		t.Fatal("a build VM still has its place")
	}
	if left, _ := os.ReadDir(filepath.Join(dataRoot, "vms")); len(left) != 0 {
		t.Errorf("left %v", left)
	}
	for n := buildVMFirstIP; n <= buildVMLastIP; n++ {
		if usedIP(n) {
			t.Errorf("%s is still taken", encodeIP(n))
		}
	}
}

func newFakeBuildVM(t *testing.T) *fakeBuildVM {
	t.Helper()
	oldRoot, oldOps, oldPoll, oldShort, oldLook := dataRoot, buildVMOps, buildVMPoll, buildVMDiskShort, buildVMDiskLook
	oldGo, oldAgain, oldWait := buildVMLetGo, buildVMEndAgain, buildVMPlaceWait
	t.Cleanup(func() {
		noBuildVMLeft(t) // nobody reads these any more
		dataRoot, buildVMOps, buildVMPoll, buildVMDiskShort, buildVMDiskLook = oldRoot, oldOps, oldPoll, oldShort, oldLook
		buildVMLetGo, buildVMEndAgain, buildVMPlaceWait = oldGo, oldAgain, oldWait
	})
	dataRoot, buildVMPoll, buildVMDiskLook, buildVMEndAgain = t.TempDir(), time.Millisecond, time.Millisecond, time.Millisecond
	f := &fakeBuildVM{ready: func() bool { return true }, boot: func() error { return nil }}
	buildVMDiskShort = f.short.Load
	buildVMOps.cids = func() map[uint32]bool { return f.cids }
	buildVMOps.boot = func(id string, cid uint32, ipIdx, _ int) error {
		if _, err := os.Stat(filepath.Join(dataRoot, "vms", id, "build-ctx.ro.raw")); err != nil {
			t.Errorf("booted before its disks were there: %v", err)
		}
		if !usedIP(ipIdx) || !isBuildVM(id) || cid < buildVMFirstCid {
			t.Errorf("booted as %s, cid %d, address %d (taken: %v)", id, cid, ipIdx, usedIP(ipIdx))
		}
		if err := f.boot(); err != nil {
			return err
		}
		f.mu.Lock()
		defer f.mu.Unlock()
		f.booted, f.alive = append(f.booted, id), true
		return nil
	}
	buildVMOps.ready = func(string) bool { return f.ready() }
	buildVMOps.alive = func(string) bool { f.mu.Lock(); defer f.mu.Unlock(); return f.alive }
	buildVMOps.kill = func(id string) bool {
		f.mu.Lock()
		defer f.mu.Unlock()
		if f.alive && !f.immortal { // as teardownVM does
			ipMu.Lock()
			for n := buildVMFirstIP; n <= buildVMLastIP; n++ {
				delete(usedIPs, n)
			}
			ipMu.Unlock()
		}
		f.killed, f.alive = append(f.killed, id), f.alive && f.immortal
		return !f.immortal
	}
	buildVMOps.call = func(_ context.Context, _ string, r buildVMReq) (buildVMResp, error) {
		switch r.Op {
		case "proc_start":
			return buildVMResp{OK: true, Handle: "h"}, nil
		case "proc_stdin":
			b, _ := base64.StdEncoding.DecodeString(r.Data)
			f.stdin += string(b)
			return buildVMResp{OK: true}, nil
		}
		return f.logs(r)
	}
	return f
}

func usedIP(idx int) bool { ipMu.Lock(); defer ipMu.Unlock(); return usedIPs[idx] }

func usedIPCount() int { ipMu.Lock(); defer ipMu.Unlock(); return len(usedIPs) }

// guestOutput answers proc_logs as the guest agent does for a command that said
// these things and ended with code.
func guestOutput(stdout, stderr string, code int) func(buildVMReq) (buildVMResp, error) {
	b64 := func(s string) string { return base64.StdEncoding.EncodeToString([]byte(s)) }
	part := func(s string, from, limit int64) (string, int64) {
		s = s[min(int(from), len(s)):]
		s = s[:min(int(limit), len(s))]
		return b64(s), from + int64(len(s))
	}
	return func(r buildVMReq) (buildVMResp, error) {
		no, yes := false, true
		a := buildVMResp{OK: true, Running: &no, Drained: &yes, ExitCode: code}
		a.Stdout, a.StdoutOffset = part(stdout, r.Offset, 7)
		a.Stderr, a.StderrOffset = part(stderr, r.StderrOffset, r.Limit)
		return a, nil
	}
}

func aBuild(log *strings.Builder, collect func(jail string, result []byte) error) buildVMJob {
	return buildVMJob{
		Disks: func(_ context.Context, jail string) error {
			return os.WriteFile(filepath.Join(jail, "build-ctx.ro.raw"), []byte("src"), 0o600)
		},
		Cmd: []string{"build"}, Stdin: func(context.Context) ([]byte, error) { return []byte(strings.Repeat("s", 600<<10)), nil },
		Log: func(b []byte) { log.Write(b) },
		Collect: func(_ context.Context, jail string, result []byte) error {
			return collect(jail, result)
		},
	}
}

func TestABuildVMEndsWithItsBuild(t *testing.T) {
	died := errors.New("dial: no such file")
	cases := []struct {
		name  string
		set   func(f *fakeBuildVM, cancel func())
		want  func(err error) bool
		boots bool
	}{
		{"a build that worked", func(f *fakeBuildVM, _ func()) {}, func(err error) bool { return err == nil }, true},
		{"a build that failed", func(f *fakeBuildVM, _ func()) { f.logs = guestOutput("no\n", "why", 3) },
			func(err error) bool {
				var e *buildVMExit
				return errors.As(err, &e) && e.Code == 3 && string(e.Result) == "why"
			}, true},
		{"a VM that does not start", func(f *fakeBuildVM, _ func()) { f.boot = func() error { return errors.New("ch start") } },
			func(err error) bool { return err != nil }, false},
		{"a guest that never answers", func(f *fakeBuildVM, _ func()) { f.ready = func() bool { return false } },
			func(err error) bool { return err != nil }, true},
		{"a VM that dies", func(f *fakeBuildVM, _ func()) {
			f.logs = func(buildVMReq) (buildVMResp, error) { _ = buildVMOps.kill("itself"); return buildVMResp{}, died }
		}, func(err error) bool { return errors.Is(err, errBuildVMDied) }, true},
		{"a cancel while it boots", func(f *fakeBuildVM, cancel func()) {
			f.ready = func() bool { cancel(); select {} }
		}, func(err error) bool { return errors.Is(err, context.Canceled) }, true},
		{"a cancel while it builds", func(f *fakeBuildVM, cancel func()) {
			f.logs = func(buildVMReq) (buildVMResp, error) {
				cancel()
				yes := true
				return buildVMResp{OK: true, Running: &yes}, nil
			}
		}, func(err error) bool { return errors.Is(err, context.Canceled) }, true},
		{"a host short of disk space", func(f *fakeBuildVM, _ func()) { f.short.Store(true) },
			func(err error) bool { return errors.Is(err, errBuildVMDiskFull) }, false},
		{"a host that gets short while a silent guest writes", func(f *fakeBuildVM, _ func()) {
			f.logs = func(buildVMReq) (buildVMResp, error) { f.short.Store(true); return buildVMResp{}, died }
		}, func(err error) bool { return errors.Is(err, errBuildVMDiskFull) }, true},
		{"a result that is not whole", func(f *fakeBuildVM, _ func()) {
			f.logs = func(r buildVMReq) (buildVMResp, error) {
				a, _ := guestOutput("", "the end of it", 0)(r)
				a.StderrDropped = 44 << 10
				return a, nil
			}
		}, func(err error) bool { return err != nil && strings.Contains(err.Error(), "not whole") }, true},
		{"a result that is no base64", func(f *fakeBuildVM, _ func()) {
			f.logs = func(r buildVMReq) (buildVMResp, error) {
				a, _ := guestOutput("", "", 0)(r)
				a.Stderr = "%"
				return a, nil
			}
		}, func(err error) bool { return err != nil && strings.Contains(err.Error(), "not whole") }, true},
		{"a result without an end", func(f *fakeBuildVM, _ func()) {
			f.logs = func(r buildVMReq) (buildVMResp, error) {
				return guestOutput("", strings.Repeat("x", int(r.StderrOffset)+buildVMLogChunk), 0)(r)
			}
		}, func(err error) bool { return err != nil && strings.Contains(err.Error(), "too long") }, true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			f := newFakeBuildVM(t)
			f.logs = guestOutput("STEP 1\nSTEP 2\ndone\n", `{"ok":true}`, 0)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			c.set(f, cancel)
			var log strings.Builder
			collected := false
			err := runBuildVM(ctx, aBuild(&log, func(jail string, result []byte) error {
				collected = true
				if buildVMOps.alive("") {
					t.Error("its disks were taken while it could still write them")
				}
				if _, err := os.Stat(filepath.Join(jail, "build-ctx.ro.raw")); err != nil || string(result) != `{"ok":true}` {
					t.Errorf("nothing to collect: %v, %q", err, result)
				}
				return nil
			}))
			if !c.want(err) {
				t.Errorf("err = %v", err)
			}
			if collected != (err == nil) {
				t.Errorf("collected = %v after err = %v", collected, err)
			}
			if err == nil && (log.String() != "STEP 1\nSTEP 2\ndone\n" || f.stdin != strings.Repeat("s", 600<<10)) {
				t.Errorf("log %q, %d bytes of stdin", log.String(), len(f.stdin))
			}
			if (len(f.booted) == 1) != c.boots || f.alive || (c.boots && len(f.killed) == 0) {
				t.Errorf("booted %v, killed %v, still running: %v", f.booted, f.killed, f.alive)
			}
			noBuildVMLeft(t)
		})
	}
}

func TestBuildVMsNeverShareACid(t *testing.T) {
	ids, cids := map[string]bool{}, map[uint32]bool{}
	first, _ := newBuildVMID()
	for range 1000 {
		id, cid := newBuildVMID()
		if ids[id] || cids[cid] || len(id) != len(first) || cid <= 1_000_100 || cid >= 10_000_000 {
			t.Fatalf("%s, cid %d", id, cid)
		}
		ids[id], cids[cid] = true, true
	}
	// An earlier agent's is another one, at the same count too: its jail may be on its way
	// out while this agent's build has its own.
	id, _ := newBuildVMID()
	defer func(agent uint32) { buildVMAgent = agent }(buildVMAgent)
	buildVMAgent++
	buildVMSeq.Add(^uint32(0))
	if again, _ := newBuildVMID(); again == id {
		t.Errorf("two agents have the id %s", id)
	}
}

// The host may get short of disk, or the build be cancelled, in any step. No later one is
// made then, and none waits for the step's own end.
func TestABuildEndsInTheMiddleOfAnyStep(t *testing.T) {
	steps := []string{"disks", "boot", "ready", "proc_start", "stdin", "proc_stdin", "proc_logs", "kill", "collect"}
	for _, why := range []string{"cancel", "deadline", "disk"} {
		for i, step := range steps {
			t.Run(why+" in "+step, func(t *testing.T) {
				f := newFakeBuildVM(t)
				buildVMLetGo = 20 * time.Millisecond
				f.logs = guestOutput("", "", 0)
				ctx, cancel := context.WithCancel(context.Background())
				defer cancel()
				want := context.Canceled
				if why == "disk" {
					want = errBuildVMDiskFull
				} else if why == "deadline" {
					want = context.DeadlineExceeded
					var end context.CancelCauseFunc
					ctx, end = context.WithCancelCause(ctx)
					cancel = func() { end(context.DeadlineExceeded) }
				}
				var mu sync.Mutex
				var did []string
				busy := "" // the job's function that runs
				hang := make(chan struct{})
				// at is called in every step. In the one of this test the build ends, and
				// the step goes on: until its context is over, if it has one.
				at := func(name string, ctx context.Context) {
					mu.Lock()
					did = append(did, name)
					mu.Unlock()
					if name != step {
						return
					}
					if why == "disk" {
						f.short.Store(true)
					} else {
						cancel()
					}
					if ctx != nil {
						<-ctx.Done()
						if why == "cancel" {
							time.Sleep(3 * buildVMLetGo) // it has something to put away
						}
					} else {
						<-hang
					}
				}
				f.boot = func() error { at("boot", nil); return nil }
				f.ready = func() bool { at("ready", nil); return true }
				call, kill := buildVMOps.call, buildVMOps.kill
				buildVMOps.call = func(ctx context.Context, id string, r buildVMReq) (buildVMResp, error) {
					at(r.Op, ctx)
					return call(ctx, id, r)
				}
				killed := false
				buildVMOps.kill = func(id string) bool {
					if !killed {
						killed = true
						if i >= 7 {
							at("kill", nil)
						}
					}
					return kill(id)
				}
				if i > 0 && i < 7 {
					time.AfterFunc(5*buildVMLetGo, func() { close(hang) })
				} else {
					time.AfterFunc(3*buildVMLetGo, func() { close(hang) })
				}
				ask := func(name string, ctx context.Context) error {
					mu.Lock()
					busy = name
					mu.Unlock()
					at(name, ctx)
					mu.Lock()
					defer mu.Unlock()
					busy = ""
					if ctx.Err() != nil {
						return errors.New("signal: killed") // as a tool says that the context ended
					}
					return nil
				}
				t0 := time.Now()
				err := runBuildVM(ctx, buildVMJob{
					Disks: func(ctx context.Context, jail string) error {
						if err := ask("disks", ctx); err != nil {
							return err
						}
						return os.WriteFile(filepath.Join(jail, "build-ctx.ro.raw"), nil, 0o600)
					},
					Stdin: func(ctx context.Context) ([]byte, error) {
						if err := ask("stdin", ctx); err != nil && why != "disk" { // which it does not say
							return nil, err
						}
						return nil, nil
					},
					Collect: func(ctx context.Context, _ string, _ []byte) error { return ask("collect", ctx) },
				})
				mu.Lock()
				if busy != "" {
					t.Errorf("it returned while %s ran", busy)
				}
				mu.Unlock()
				if took := time.Since(t0); !errors.Is(err, want) || took > 2*time.Second {
					t.Errorf("err = %v after %s", err, took)
				}
				noBuildVMLeft(t)
				mu.Lock()
				defer mu.Unlock()
				if last := did[len(did)-1]; last != step {
					t.Errorf("it went on to %s: %v", last, did)
				}
				f.mu.Lock()
				defer f.mu.Unlock()
				if f.alive || len(f.booted) != min(i, 1) {
					t.Errorf("booted %v, still running: %v", f.booted, f.alive)
				}
			})
		}
	}
}

// A boot that comes back after its build was given up is undone once, and until then no
// other build has a VM.
func TestALateVMKeepsItsPlace(t *testing.T) {
	f := newFakeBuildVM(t)
	buildVMLetGo, buildVMPlaceWait = time.Millisecond, 20*time.Millisecond
	ctx, cancel := context.WithCancel(context.Background())
	late := make(chan struct{})
	f.logs = guestOutput("", "", 0)
	f.boot = func() error { cancel(); <-late; return nil }
	var log strings.Builder
	none := func(string, []byte) error { t.Error("collected"); return nil }
	if err := runBuildVM(ctx, aBuild(&log, none)); !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v", err)
	}
	if err := runBuildVM(context.Background(), aBuild(&log, none)); err == nil || !strings.Contains(err.Error(), "earlier build") {
		t.Errorf("beside a VM that starts: err = %v", err)
	}
	close(late)
	noBuildVMLeft(t)
	if len(f.booted) != 1 || len(f.killed) != 1 {
		t.Errorf("booted %v, killed %v", f.booted, f.killed)
	}
	f.boot = func() error { return nil }
	if err := runBuildVM(context.Background(), aBuild(&log, func(string, []byte) error { return nil })); err != nil {
		t.Errorf("after it: %v", err)
	}
}

func TestABuildVMTakesNoJailAndNoCidOfAnother(t *testing.T) {
	f := newFakeBuildVM(t)
	f.logs = guestOutput("", "", 0)
	n := buildVMSeq.Load()
	theirs := filepath.Join(dataRoot, "vms", fmt.Sprintf("%s%08x-%06d", buildVMPrefix, buildVMAgent, (n+1)%buildVMCids), "disk")
	if err := os.MkdirAll(theirs, 0o700); err != nil {
		t.Fatal(err)
	}
	var log strings.Builder
	collect := func(string, []byte) error { return nil }
	if err := runBuildVM(context.Background(), aBuild(&log, collect)); !errors.Is(err, os.ErrExist) {
		t.Errorf("err = %v", err)
	}
	if _, err := os.Stat(theirs); err != nil {
		t.Errorf("it removed a jail that is not its own: %v", err)
	}
	_ = os.RemoveAll(filepath.Dir(theirs))

	f.cids = map[uint32]bool{buildVMFirstCid + (n+2)%buildVMCids: true, buildVMFirstCid + (n+3)%buildVMCids: true}
	var cid uint32
	boot := buildVMOps.boot
	buildVMOps.boot = func(id string, c uint32, ip, gb int) error { cid = c; return boot(id, c, ip, gb) }
	if err := runBuildVM(context.Background(), aBuild(&log, collect)); err != nil || cid == 0 || f.cids[cid] {
		t.Errorf("cid %d, taken %v, err = %v", cid, f.cids, err)
	}
}

func TestABuildVMThatDoesNotEndKeepsItsDisks(t *testing.T) {
	f := newFakeBuildVM(t)
	f.logs, f.immortal = guestOutput("", "", 0), true
	buildVMPlaceWait = time.Millisecond
	var log strings.Builder
	job := aBuild(&log, func(string, []byte) error {
		t.Error("its disks were taken while it could still write them")
		return nil
	})
	err := runBuildVM(context.Background(), job)
	left, _ := os.ReadDir(filepath.Join(dataRoot, "vms"))
	if err == nil || len(left) != 1 {
		t.Errorf("err = %v, jails %v", err, left)
	}
	if err := runBuildVM(context.Background(), job); err == nil || !strings.Contains(err.Error(), "earlier build") {
		t.Errorf("beside it: err = %v", err)
	}
	f.mu.Lock()
	f.immortal = false // the kernel let go of it
	f.mu.Unlock()
	noBuildVMLeft(t)
}

// Real processes: that a VM is not in vms, or was sent SIGKILL, does not make it gone.
func TestABuildVMIsGoneWhenItsProcessIs(t *testing.T) {
	old := buildVMKillWait
	t.Cleanup(func() { buildVMKillWait = old })
	buildVMKillWait = 200 * time.Millisecond
	id, cid := newBuildVMID()
	onSurvivingDecoy(t, id, func(root, _ string, pid int) string {
		withPool(t, root)
		if killBuildVM(id) && !decoyKilledByOthers(pid) {
			return "a hypervisor that runs, and is in no map, counts as gone"
		}
		return ""
	})
	root := t.TempDir()
	withPool(t, root)
	jail := filepath.Join(root, "vms", id)
	if err := os.MkdirAll(jail, 0o755); err != nil {
		t.Fatal(err)
	}
	old2 := killPid
	killPid = func(pid int) error { return syscall.Kill(pid, syscall.SIGKILL) }
	defer func() { killPid = old2 }()
	startJailCH(t, jail, "--vsock", fmt.Sprintf("cid=%d,socket=%s/vsock.sock", cid, jail))
	if !liveCHCids()[cid] {
		t.Errorf("cid %d of a live hypervisor is not seen", cid)
	}
	if !killBuildVM(id) {
		t.Error("it does not end")
	}
	if procs, ok := scanCHProcs(); !ok || procs[filepath.Join(jail, "api.sock")] != 0 {
		t.Errorf("it said gone, but it runs: %v", procs)
	}
}
