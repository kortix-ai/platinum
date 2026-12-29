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
	alive, torn    bool
	immortal       bool
	short          atomic.Bool // of disk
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
	buildVMOps.proc = func(string) buildVMProc { return buildVMProc{} }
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
		f.booted, f.alive, f.torn = append(f.booted, id), true, false
		return nil
	}
	buildVMOps.ready = func(string) bool { return f.ready() }
	buildVMOps.alive = func(string) bool { f.mu.Lock(); defer f.mu.Unlock(); return f.alive }
	buildVMOps.kill = func(id string, _ buildVMProc) bool {
		f.mu.Lock()
		defer f.mu.Unlock()
		if f.alive && !f.torn { // as teardownVM does, which has one try
			f.torn = true
			ipMu.Lock()
			for n := buildVMFirstIP; n <= buildVMLastIP; n++ {
				if usedIPs[n] && f.immortal {
					liveHeldIP[n] = struct{}{}
				} else {
					delete(usedIPs, n)
				}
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
			f.logs = func(buildVMReq) (buildVMResp, error) {
				_ = buildVMOps.kill("itself", buildVMProc{})
				return buildVMResp{}, died
			}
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
				buildVMOps.kill = func(id string, p buildVMProc) bool {
					if !killed {
						killed = true
						if i >= 7 {
							at("kill", nil)
						}
					}
					return kill(id, p)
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
					Collect: func(ctx context.Context, _ string, _ []byte) error {
						if err := ask("collect", ctx); err != nil && why != "deadline" { // the same
							return err
						}
						return nil
					},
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

// Before there is a VM the host may hang too.
func TestABuildEndsWhileTheHostHangs(t *testing.T) {
	newFakeBuildVM(t)
	buildVMLetGo = time.Millisecond
	hang := make(chan struct{})
	buildVMDiskShort = func() bool { <-hang; return false }
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Millisecond)
	defer cancel()
	time.AfterFunc(2*time.Second, func() { close(hang) })
	var log strings.Builder
	t0 := time.Now()
	if err := runBuildVM(ctx, aBuild(&log, nil)); !errors.Is(err, context.DeadlineExceeded) || time.Since(t0) > time.Second {
		t.Errorf("err = %v after %s", err, time.Since(t0))
	}
	noBuildVMLeft(t)
}

func TestACancelAfterCollectIsTooLate(t *testing.T) {
	f := newFakeBuildVM(t)
	f.logs = guestOutput("", "", 0)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	kill, collected := buildVMOps.kill, false
	buildVMOps.kill = func(id string, p buildVMProc) bool {
		if collected {
			cancel()
		}
		return kill(id, p)
	}
	var log strings.Builder
	if err := runBuildVM(ctx, aBuild(&log, func(string, []byte) error { collected = true; return nil })); err != nil || ctx.Err() == nil {
		t.Errorf("err = %v, ctx %v", err, ctx.Err())
	}
}

func TestABuildVMTakesNoJailAndNoCidOfAnother(t *testing.T) {
	f := newFakeBuildVM(t)
	f.logs = guestOutput("", "", 0)
	n := buildVMSeq.Load()
	theirs := func(n uint32) string { // an earlier agent's
		return filepath.Join(dataRoot, "vms", fmt.Sprintf("%s%08x-%06d", buildVMPrefix, buildVMAgent+1, n%buildVMCids))
	}
	for i := uint32(1); i <= 2; i++ {
		if err := os.MkdirAll(filepath.Join(theirs(n+i), "disk"), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	var cid uint32
	boot := buildVMOps.boot
	buildVMOps.boot = func(id string, c uint32, ip, gb int) error { cid = c; return boot(id, c, ip, gb) }
	var log strings.Builder
	if err := runBuildVM(context.Background(), aBuild(&log, func(string, []byte) error { return nil })); err != nil || cid != buildVMFirstCid+(n+3)%buildVMCids {
		t.Errorf("cid %d after %d, err = %v", cid, buildVMFirstCid+n, err)
	}
	v := &buildVMRun{id: filepath.Base(theirs(n + 1)), jail: theirs(n + 1)}
	if !v.end() || !isThere(filepath.Join(theirs(n+1), "disk")) {
		t.Error("it removed a jail that it did not make")
	}
	_ = os.RemoveAll(filepath.Join(dataRoot, "vms"))

	if err := os.WriteFile(filepath.Join(dataRoot, "vms"), nil, 0o600); err != nil { // cannot be listed
		t.Fatal(err)
	}
	if err := runBuildVM(context.Background(), aBuild(&log, nil)); err == nil || !strings.Contains(err.Error(), "CIDs") {
		t.Errorf("without knowing which are taken: err = %v", err)
	}
	_ = os.Remove(filepath.Join(dataRoot, "vms"))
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

// Real processes. A VM's own exit can hang, and then no scan shows it any more: it is there
// until its pid is gone, however often it is asked, and so is its address.
func TestABuildVMIsGoneWhenItsProcessIs(t *testing.T) {
	oldWait, oldStatus, oldExists := buildVMKillWait, procStatusOf, procExists
	t.Cleanup(func() { buildVMKillWait, procStatusOf, procExists = oldWait, oldStatus, oldExists })
	buildVMKillWait = 100 * time.Millisecond
	id, _ := newBuildVMID()
	t.Cleanup(func() { wedgedVMMs.Delete(id) })
	onSurvivingDecoy(t, id, func(root, jail string, pid int) string {
		withPool(t, root)
		trackFakeVM(id, encodeIP(buildVMFirstIP))
		vmsMu.Lock()
		vms[id].jailDir = jail
		vmsMu.Unlock()
		ipMu.Lock()
		usedIPs[buildVMFirstIP] = true
		ipMu.Unlock()
		v := &buildVMRun{id: id, jail: jail, ipIdx: buildVMFirstIP, made: true, booted: true, tracked: true, proc: buildVMProcOf(id)}
		defer func() { procStatusOf, procExists = oldStatus, oldExists }()
		if v.proc.pid != pid || !v.proc.lives() {
			return fmt.Sprintf("its process is %+v, want pid %d", v.proc, pid)
		}
		if (buildVMProc{pid: pid, start: v.proc.start + 1}).lives() {
			return "another process with its pid counts as the VM"
		}
		for _, try := range []string{"that runs, and is in no map after this", "that no scan shows"} {
			gone := v.end()
			// Not decoyKilledByOthers, which would believe the stand-in below.
			if state, flags, ok := oldStatus(itoa(pid)); !ok || state == 'Z' || flags&pfExiting != 0 {
				return ""
			}
			if gone || !isThere(jail) || !usedIP(buildVMFirstIP) {
				return fmt.Sprintf("a hypervisor %s: gone %v, jail there %v, address held %v", try, gone, isThere(jail), usedIP(buildVMFirstIP))
			}
			if try != "that no scan shows" && killBuildVM(id, buildVMProc{}) {
				return "a hypervisor that runs, and whose pid was never known, counts as gone"
			}
			procStatusOf = func(p string) (byte, uint64, bool) {
				if p == itoa(pid) {
					return 'D', pfExiting, true
				}
				return oldStatus(p)
			}
		}
		procExists = func(p string) bool { return p != itoa(pid) && oldExists(p) }
		if !v.end() || isThere(jail) || usedIP(buildVMFirstIP) {
			return fmt.Sprintf("it is gone, and its jail is there: %v, its address held: %v", isThere(jail), usedIP(buildVMFirstIP))
		}
		return ""
	})
}

func TestABuildVMIsKilled(t *testing.T) {
	root := t.TempDir()
	withPool(t, root)
	id, _ := newBuildVMID()
	if p, err := os.FindProcess(startJailCH(t, vmJail(t, id))); err == nil {
		go func() { _, _ = p.Wait() }() // as watchCHExit does
	}
	if !killBuildVM(id, buildVMProcOf(id)) {
		t.Error("it does not end")
	}
	if procs, ok := scanCHProcs(); !ok || procs[filepath.Join(root, "vms", id, "api.sock")] != 0 {
		t.Errorf("it said gone, but it runs: %v", procs)
	}
}
