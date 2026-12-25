package main

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/l2iso"
	"golang.org/x/sys/unix"
)

func withL2BindGroup(t *testing.T, on bool) {
	t.Helper()
	old := l2BindGroupCommit.Load()
	l2BindGroupCommit.Store(on)
	oldBatch := tryNativeTapBindingsBatch
	t.Cleanup(func() { l2BindGroupCommit.Store(old); tryNativeTapBindingsBatch = oldBatch })
}

func TestNoteL2BindGroupCommitFollowsTheHeartbeat(t *testing.T) {
	withL2BindGroup(t, false)
	on, off := true, false
	noteL2BindGroupCommit(&on)
	if !l2BindGroupCommit.Load() {
		t.Fatal("true did not turn it on")
	}
	noteL2BindGroupCommit(nil)
	if !l2BindGroupCommit.Load() {
		t.Fatal("an absent field turned it off")
	}
	noteL2BindGroupCommit(&off)
	if l2BindGroupCommit.Load() {
		t.Fatal("false did not turn it off")
	}
}

// committedTaps reads the TAP names out of merged groups (the 16-byte ifname head of each key).
func committedTaps(groups []nativeBindingGroup) map[string]int {
	out := map[string]int{}
	for _, g := range groups {
		for _, e := range g.elems {
			out[strings.TrimRight(string(e.Key[:16]), "\x00")]++
		}
	}
	return out
}

// 64 starts at once with the flag: every one returns with its TAP declared and its three elements committed, in
// fewer transactions than starts; and a reconciler that takes l2Mu at any moment never sees a declared TAP whose
// elements are not committed (declare and commit share one critical section). Run with -race.
func TestGroupedStagingDeclaresAndBindsBeforeReturningUnderConcurrency(t *testing.T) {
	r := newRecorder()
	r.install(t)
	withL2BindGroup(t, true)
	var mu sync.Mutex
	committed := map[string]int{}
	var txns atomic.Int32
	tryNativeTapBindingsBatch = func(groups []nativeBindingGroup) error {
		txns.Add(1)
		time.Sleep(2 * time.Millisecond) // a commit takes a while: later starts queue behind it
		mu.Lock()
		for tap, n := range committedTaps(groups) {
			committed[tap] += n
		}
		mu.Unlock()
		return nil
	}
	tryNativeTapBindings = func(tap string, adds []tapBindingAdd) error {
		txns.Add(1)
		mu.Lock()
		committed[tap] += len(adds)
		mu.Unlock()
		return nil
	}
	const n = 64
	stop := make(chan struct{})
	var violations atomic.Int32
	var recon sync.WaitGroup
	recon.Add(1)
	go func() { // the reconciler's view: l2Mu held, every declared TAP must already have its elements
		defer recon.Done()
		for {
			select {
			case <-stop:
				return
			default:
			}
			l2Mu.Lock()
			mu.Lock()
			for tap := range managedTaps {
				if strings.HasPrefix(tap, "pt-g") && committed[tap] != 3 {
					violations.Add(1)
				}
			}
			mu.Unlock()
			l2Mu.Unlock()
			runtime.Gosched()
		}
	}()
	var wg sync.WaitGroup
	start := make(chan struct{})
	early := make(chan string, n)
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			tap := fmt.Sprintf("pt-g%d", i)
			<-start
			stageTapBindings(tap, l2iso.Binding{IP: fmt.Sprintf("10.42.%d.%d", 1+i/200, 2+i%200), MAC: fmt.Sprintf("02:42:0a:2a:%02x:%02x", 1+i/200, 2+i%200)})
			// Returned: declared and bound, before the caller could join the bridge.
			l2Mu.Lock()
			_, declared := managedTaps[tap]
			l2Mu.Unlock()
			mu.Lock()
			got := committed[tap]
			mu.Unlock()
			if !declared || got != 3 {
				early <- fmt.Sprintf("%s returned declared=%v elements=%d", tap, declared, got)
			}
		}(i)
	}
	close(start)
	done := make(chan struct{})
	go func() { wg.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(20 * time.Second):
		t.Fatal("starts did not all return: a round lost its lead")
	}
	close(stop)
	recon.Wait()
	close(early)
	for e := range early {
		t.Error(e)
	}
	if v := violations.Load(); v != 0 {
		t.Fatalf("the reconciler saw %d declared TAPs without their elements", v)
	}
	if got := txns.Load(); got >= n {
		t.Fatalf("%d transactions for %d starts: nothing was grouped", got, n)
	}
	l2BindQ.Lock()
	leading, left := l2BindQ.leading, len(l2BindQ.pending)
	l2BindQ.Unlock()
	if leading || left != 0 {
		t.Fatalf("after the burst: leading=%v pending=%d", leading, left)
	}
	if len(r.scripts) != 0 || len(r.cmds) != 0 {
		t.Fatalf("the nft fallbacks ran: %d scripts, %d commands", len(r.scripts), len(r.cmds))
	}
}

// A round's batch that fails commits nothing; each of its starts then commits the way it always did: native,
// then one nft script, then element by element. A start whose TAP name cannot be encoded natively never joins the
// batch and takes that path on its own.
func TestGroupedStagingFallsBackPerStartWhenTheBatchFails(t *testing.T) {
	r := newRecorder()
	r.install(t)
	withL2BindGroup(t, true)
	var per []string
	var mu sync.Mutex
	tryNativeTapBindingsBatch = func([]nativeBindingGroup) error { return errors.New("EBUSY") }
	tryNativeTapBindings = func(tap string, adds []tapBindingAdd) error {
		mu.Lock()
		per = append(per, tap)
		mu.Unlock()
		return errors.New("native refused") // then the nft script path
	}
	reqs := []*l2BindReq{
		{tap: "pt-f1", binds: []l2iso.Binding{{IP: "10.42.5.1", MAC: "02:42:0a:2a:05:01"}}},
		{tap: "pt-f2", binds: []l2iso.Binding{{IP: "10.42.5.2", MAC: "02:42:0a:2a:05:02"}}},
		{tap: "pt-a-name-longer-than-16", binds: []l2iso.Binding{{IP: "10.42.5.3"}}},
	}
	l2Mu.Lock()
	commitTapBindings(reqs)
	l2Mu.Unlock()
	sort.Strings(per)
	if strings.Join(per, ",") != "pt-a-name-longer-than-16,pt-f1,pt-f2" {
		t.Fatalf("per-start native tries %v", per)
	}
	if len(r.scripts) != 3 {
		t.Fatalf("%d nft scripts, want one per start: %v", len(r.scripts), r.scripts)
	}
	for _, tap := range []string{"pt-f1", "pt-f2", "pt-a-name-longer-than-16"} {
		if !strings.Contains(r.allScripts(), tap) {
			t.Fatalf("no script bound %s", tap)
		}
	}

	// The batch works: only the start it could not take goes alone.
	per, r.scripts = nil, nil
	var batched map[string]int
	tryNativeTapBindingsBatch = func(groups []nativeBindingGroup) error { batched = committedTaps(groups); return nil }
	l2Mu.Lock()
	commitTapBindings(reqs)
	l2Mu.Unlock()
	if batched["pt-f1"] != 3 || batched["pt-f2"] != 3 || len(batched) != 2 {
		t.Fatalf("batched %v", batched)
	}
	if strings.Join(per, ",") != "pt-a-name-longer-than-16" {
		t.Fatalf("alone %v", per)
	}
}

// Off, and one start alone with it on: the path is exactly the old one (the per-TAP native try), never a batch.
func TestStagingWithoutAGroupIsTheOldPath(t *testing.T) {
	r := newRecorder()
	r.install(t)
	for _, on := range []bool{false, true} {
		withL2BindGroup(t, on)
		batches := 0
		tryNativeTapBindingsBatch = func([]nativeBindingGroup) error { batches++; return nil }
		var per []string
		tryNativeTapBindings = func(tap string, adds []tapBindingAdd) error {
			per = append(per, fmt.Sprint(tap, len(adds)))
			return nil
		}
		stageTapBindings("pt-solo", l2iso.Binding{IP: "10.42.9.9", MAC: "02:42:0a:2a:09:09"})
		if batches != 0 || strings.Join(per, ",") != "pt-solo3" {
			t.Fatalf("on=%v: batches %d, per-TAP %v", on, batches, per)
		}
		l2Mu.Lock()
		_, declared := managedTaps["pt-solo"]
		l2Mu.Unlock()
		if !declared {
			t.Fatalf("on=%v: not declared", on)
		}
	}
}

// Against the kernel, in a network namespace of its own (as root, or re-run under `unshare -rn`): one batch binds
// several TAPs' elements in the real pt_l2_v1 sets, and every one reads back.
func TestBatchedBindingsCommitInTheKernel(t *testing.T) {
	if _, err := exec.LookPath("nft"); err != nil {
		t.Skip("no nft binary")
	}
	if os.Geteuid() != 0 {
		if os.Getenv("PT_TEST_IN_USERNS") == "1" {
			t.Skip("not root even in the user namespace")
		}
		cmd := exec.Command("unshare", "-rn", os.Args[0], "-test.run", "^TestBatchedBindingsCommitInTheKernel$", "-test.v")
		cmd.Env = append(os.Environ(), "PT_TEST_IN_USERNS=1")
		out, err := cmd.CombinedOutput()
		if err != nil && !strings.Contains(string(out), "--- FAIL") {
			t.Skipf("no user namespace here (%v): %s", err, strings.TrimSpace(string(out)))
		}
		if err != nil || !strings.Contains(string(out), "--- PASS: TestBatchedBindingsCommitInTheKernel") {
			t.Fatalf("in a user namespace: %v\n%s", err, out)
		}
		return
	}
	done := make(chan error, 1)
	go func() {
		runtime.LockOSThread() // this thread moves to a new netns and is discarded on return
		if err := unix.Unshare(unix.CLONE_NEWNET); err != nil {
			done <- fmt.Errorf("unshare: %w", err)
			return
		}
		cmd := exec.Command("nft", "-f", "-")
		cmd.Stdin = strings.NewReader(l2iso.L2Ruleset())
		if out, err := cmd.CombinedOutput(); err != nil {
			done <- fmt.Errorf("load %s: %v %s", l2iso.BridgeTable, err, out)
			return
		}
		var groups []nativeBindingGroup
		want := map[string]bool{}
		for i := 1; i <= 3; i++ {
			tap := fmt.Sprintf("pt-k%d", i)
			ip := fmt.Sprintf("10.42.7.%d", i)
			gs, err := nativeBindingGroups(tap, tapBindingAdds([]l2iso.Binding{{IP: ip, MAC: fmt.Sprintf("02:42:0a:2a:07:%02x", i)}}))
			if err != nil {
				done <- err
				return
			}
			groups = mergeBindingGroups(groups, gs)
			want[tap+" . "+ip] = true
		}
		if err := addBindingGroupsNative(groups); err != nil {
			done <- fmt.Errorf("batched commit: %w", err)
			return
		}
		out, err := exec.Command("nft", "list", "set", "bridge", l2iso.BridgeTable, l2iso.SetTapIP).CombinedOutput()
		if err != nil {
			done <- fmt.Errorf("list: %v %s", err, out)
			return
		}
		for w := range want {
			if !strings.Contains(string(out), `"`+strings.Replace(w, " . ", `" . `, 1)) && !strings.Contains(string(out), w) {
				done <- fmt.Errorf("%s not in %s", w, out)
				return
			}
		}
		for _, set := range []string{l2iso.SetTapMAC, l2iso.SetTapIP6} {
			out, _ := exec.Command("nft", "list", "set", "bridge", l2iso.BridgeTable, set).CombinedOutput()
			if strings.Count(string(out), "pt-k") < 3 {
				done <- fmt.Errorf("%s holds %d of the 3 TAPs: %s", set, strings.Count(string(out), "pt-k"), out)
				return
			}
		}
		done <- nil
	}()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("timed out")
	}
}
