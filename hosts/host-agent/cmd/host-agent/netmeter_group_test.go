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
)

// withMeterGroup sets the flag and stubs every meter side effect: the batch, the per-binding native try, and nft
// (lists fail, so a finalize finds no counter; scripts and deletes succeed). meter starts and ends empty.
func withMeterGroup(t *testing.T, on bool) {
	t.Helper()
	old := meterBindGroupCommit.Load()
	oldBatch, oldOne, oldNft, oldRoot := tryNativeMeterBindBatch, tryNativeMeterBind, meterNft, dataRoot
	meterBindGroupCommit.Store(on)
	dataRoot = t.TempDir()
	meterNft = func(stdin string, args ...string) ([]byte, error) {
		if len(args) > 1 && args[0] == "-j" && args[1] == "list" {
			return nil, errors.New("no such counter")
		}
		return nil, nil
	}
	meter.Lock()
	meter.byTap, meter.owner = map[string]*meterBinding{}, map[string]string{}
	meter.Unlock()
	t.Cleanup(func() {
		meterBindGroupCommit.Store(old)
		tryNativeMeterBindBatch, tryNativeMeterBind, meterNft, dataRoot = oldBatch, oldOne, oldNft, oldRoot
		meter.Lock()
		meter.byTap, meter.owner = map[string]*meterBinding{}, map[string]string{}
		meter.Unlock()
	})
}

func TestNoteMeterBindGroupCommitFollowsTheHeartbeat(t *testing.T) {
	withMeterGroup(t, false)
	on, off := true, false
	noteMeterBindGroupCommit(&on)
	if !meterBindGroupCommit.Load() {
		t.Fatal("true did not turn it on")
	}
	noteMeterBindGroupCommit(nil)
	if !meterBindGroupCommit.Load() {
		t.Fatal("an absent field turned it off")
	}
	noteMeterBindGroupCommit(&off)
	if meterBindGroupCommit.Load() {
		t.Fatal("false did not turn it off")
	}
}

// 64 starts at once with the flag: every one returns with its binding created and published (its counter and its
// addresses'), in fewer transactions than starts; a reconciler holding the meter lock never sees a published binding
// whose counter was not created. Run with -race.
func TestGroupedMeterBindsCreateAndPublishBeforeReturning(t *testing.T) {
	withMeterGroup(t, true)
	var mu sync.Mutex
	created := map[string]bool{}    // by counter name
	createdFor := map[string]bool{} // by sandbox id
	var txns atomic.Int32
	record := func(b *meterBinding) {
		created[b.counter] = true
		createdFor[b.sandboxID] = true
	}
	tryNativeMeterBindBatch = func(bs []*meterBinding) error {
		txns.Add(1)
		time.Sleep(2 * time.Millisecond)
		mu.Lock()
		for _, b := range bs {
			record(b)
		}
		mu.Unlock()
		return nil
	}
	tryNativeMeterBind = func(b *meterBinding) error {
		txns.Add(1)
		time.Sleep(2 * time.Millisecond) // a lone start's commit takes a while too
		mu.Lock()
		record(b)
		mu.Unlock()
		return nil
	}
	const n = 64
	stop := make(chan struct{})
	var violations atomic.Int32
	var recon sync.WaitGroup
	recon.Add(1)
	go func() {
		defer recon.Done()
		for {
			select {
			case <-stop:
				return
			default:
			}
			meter.Lock()
			mu.Lock()
			for tap, b := range meter.byTap {
				if strings.HasPrefix(tap, "pt-m") && (!created[b.counter] || meter.owner[b.ip4] != b.counter) {
					violations.Add(1)
				}
			}
			mu.Unlock()
			meter.Unlock()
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
			sid, tap, ip := fmt.Sprintf("sbx_m%d", i), fmt.Sprintf("pt-m%d", i), fmt.Sprintf("10.42.%d.%d", 1+i/200, 2+i%200)
			<-start
			meterBindTap(sid, tap, ip)
			// Its counter is read FIRST, without the meter lock: a start woken before its round created the
			// binding would see it missing here (taking the lock first would wait for that round and hide it).
			mu.Lock()
			made := createdFor[sid]
			mu.Unlock()
			if !made {
				early <- fmt.Sprintf("%s returned before its binding was created", tap)
			}
			meter.Lock()
			b := meter.byTap[tap]
			owner := meter.owner[ip]
			meter.Unlock()
			mu.Lock()
			ok := b != nil && b.sandboxID == sid && created[b.counter] && owner == b.counter
			mu.Unlock()
			if !ok {
				early <- fmt.Sprintf("%s returned without its binding published: %+v owner=%q", tap, b, owner)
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
		t.Fatalf("the meter lock holder saw %d published bindings whose counter was not created", v)
	}
	if got := txns.Load(); got >= n {
		t.Fatalf("%d transactions for %d starts: nothing was grouped", got, n)
	}
	meterBindQ.Lock()
	leading, left := meterBindQ.leading, len(meterBindQ.pending)
	meterBindQ.Unlock()
	if leading || left != 0 {
		t.Fatalf("after the burst: leading=%v pending=%d", leading, left)
	}
}

// A round's transaction that fails created nothing; each binding is then created the old way with the SAME counter
// name (no second counter after an ambiguous ACK): native, then the nft script, with the steal retry. A TAP name
// twice in one round binds twice, the second after the first is published, so the second's is the TAP's.
func TestGroupedMeterBindsFallBackWithTheSameNames(t *testing.T) {
	withMeterGroup(t, true)
	var batched []string
	tryNativeMeterBindBatch = func(bs []*meterBinding) error {
		for _, b := range bs {
			batched = append(batched, b.counter)
		}
		return errors.New("ambiguous ACK")
	}
	var alone []string
	tryNativeMeterBind = func(b *meterBinding) error { alone = append(alone, b.counter); return errors.New("native refused") }
	var scripts []string
	meterNft = func(stdin string, args ...string) ([]byte, error) {
		if len(args) > 1 && args[0] == "-j" && args[1] == "list" {
			return nil, errors.New("no such counter")
		}
		if strings.HasPrefix(stdin, "add counter") { // the bind scripts; a finalize's delete script is not one
			scripts = append(scripts, stdin)
		}
		return nil, nil
	}
	reqs := []*meterBindReq{
		{sandboxID: "sbx_a", tap: "pt-ma", ip: "10.42.6.1"},
		{sandboxID: "sbx_b", tap: "pt-mb", ip: "10.42.6.2"},
		{sandboxID: "sbx_c", tap: "pt-ma", ip: "10.42.6.3"}, // the same TAP name again
	}
	meter.Lock()
	meterCommitRoundLocked(reqs)
	byA, byB := meter.byTap["pt-ma"], meter.byTap["pt-mb"]
	ownerA1, ownerC := meter.owner["10.42.6.1"], meter.owner["10.42.6.3"]
	meter.Unlock()
	sort.Strings(batched)
	if len(batched) != 2 {
		t.Fatalf("batched %v, want the two distinct TAPs", batched)
	}
	// Each batched binding was retried alone under its own name, then the duplicate TAP bound on its own.
	if len(alone) != 3 || !(meterHas(alone, batched[0]) && meterHas(alone, batched[1])) {
		t.Fatalf("alone %v, batched %v", alone, batched)
	}
	if len(scripts) != 3 {
		t.Fatalf("%d nft bind scripts, want 3 (one per binding after its native try)", len(scripts))
	}
	for _, s := range scripts[:2] {
		named := false
		for _, c := range batched {
			named = named || strings.Contains(s, c)
		}
		if !named {
			t.Fatalf("a fallback script used a new counter name: %q (batch had %v)", s, batched)
		}
	}
	if byA == nil || byA.sandboxID != "sbx_c" || ownerC != byA.counter || ownerA1 != "" {
		t.Fatalf("pt-ma ended %+v (owner of .1 %q, of .3 %q): the second binding must replace the first", byA, ownerA1, ownerC)
	}
	if byB == nil || byB.sandboxID != "sbx_b" {
		t.Fatalf("pt-mb ended %+v", byB)
	}
}

func meterHas(xs []string, x string) bool {
	for _, v := range xs {
		if v == x {
			return true
		}
	}
	return false
}

// Off, and one start alone with it on: the old per-binding path, never a batch.
func TestMeterBindWithoutAGroupIsTheOldPath(t *testing.T) {
	for _, on := range []bool{false, true} {
		withMeterGroup(t, on)
		batches := 0
		tryNativeMeterBindBatch = func([]*meterBinding) error { batches++; return nil }
		var per []string
		tryNativeMeterBind = func(b *meterBinding) error { per = append(per, b.sandboxID); return nil }
		meterBindTap("sbx_solo", "pt-msolo", "10.42.9.9")
		meter.Lock()
		b := meter.byTap["pt-msolo"]
		meter.Unlock()
		if batches != 0 || strings.Join(per, ",") != "sbx_solo" || b == nil {
			t.Fatalf("on=%v: batches %d, per-binding %v, published %+v", on, batches, per, b)
		}
	}
}

// Against the kernel in a user+network namespace: one batch creates several bindings; a batch with one conflicting
// address creates none of them (atomic), and the round's fallback then binds every one, the conflict by steal.
func TestMeterNativeBatchKernel(t *testing.T) {
	if os.Getenv("PT_METER_NATIVE_CHILD") == "1" {
		t.Fatal("nested fixture")
	}
	if _, err := exec.LookPath("nft"); err != nil {
		t.Skip("nft unavailable")
	}
	if out, err := exec.Command("unshare", "-Urn", "true").CombinedOutput(); err != nil {
		t.Skipf("netns unavailable: %s", out)
	}
	parent, _ := os.Readlink("/proc/self/ns/net")
	cmd := exec.Command("unshare", "-Urn", os.Args[0], "-test.run=^TestMeterNativeBatchKernelChild$", "-test.v")
	cmd.Env = append(os.Environ(), "PT_METER_NATIVE_CHILD=1", "PT_METER_NATIVE_PARENT="+parent)
	out, err := cmd.CombinedOutput()
	if err != nil || !strings.Contains(string(out), "--- PASS: TestMeterNativeBatchKernelChild") {
		t.Fatalf("%v\n%s", err, out)
	}
}

func TestMeterNativeBatchKernelChild(t *testing.T) {
	if os.Getenv("PT_METER_NATIVE_CHILD") != "1" {
		t.Skip("isolated only")
	}
	ns, _ := os.Readlink("/proc/self/ns/net")
	if ns == os.Getenv("PT_METER_NATIVE_PARENT") || os.Getenv("PT_METER_NATIVE_PARENT") == "" {
		t.Fatal("not isolated")
	}
	dataRoot = t.TempDir()
	if _, err := ensureMeterTable(); err != nil {
		t.Fatal(err)
	}
	mk := func(i int, epoch string) *meterBinding {
		sid := fmt.Sprintf("sbx_k%d", i)
		name, _ := meterCounterName(sid, epoch)
		return &meterBinding{sandboxID: sid, epoch: epoch, counter: name, ip4: fmt.Sprintf("10.42.8.%d", i), ip6: fmt.Sprintf("fd11:17ec:184c::a2a:8%02d", i)}
	}
	bs := []*meterBinding{mk(1, "0000aa01"), mk(2, "0000aa02"), mk(3, "0000aa03")}
	if err := bindMeterNativeBatch(bs); err != nil {
		t.Fatalf("batch: %v", err)
	}
	st, err := listMeterState()
	if err != nil {
		t.Fatal(err)
	}
	for _, b := range bs {
		if st.m4[b.ip4] != b.counter || st.m6[b.ip6] != b.counter {
			t.Fatalf("%s not bound: %+v", b.counter, st)
		}
		if _, ok := st.counters[b.counter]; !ok {
			t.Fatalf("%s: no counter", b.counter)
		}
	}
	// One full round (meterBindRoundMaxReqs) of dual-stack 10.42.x bindings, sent directly: the kernel commits it and
	// every ACK fits the batch socket's receive buffer (three ACKs per binding).
	var full []*meterBinding
	for i := 0; i < meterBindRoundMaxReqs; i++ {
		sid := fmt.Sprintf("sbx_full%02d", i)
		ip4 := fmt.Sprintf("10.42.%d.%d", 100+i/200, 2+i%200)
		ip6, ok := l2iso.GuestIP6(ip4)
		if !ok {
			t.Fatalf("no guest IPv6 for %s", ip4)
		}
		name, _ := meterCounterName(sid, "0000bb01")
		full = append(full, &meterBinding{sandboxID: sid, epoch: "0000bb01", counter: name, ip4: ip4, ip6: ip6})
	}
	if err := bindMeterNativeBatch(full); err != nil {
		t.Fatalf("a full round of %d dual-stack bindings: %v", len(full), err)
	}
	st, err = listMeterState()
	if err != nil {
		t.Fatal(err)
	}
	for _, b := range full {
		if st.m4[b.ip4] != b.counter || st.m6[b.ip6] != b.counter {
			t.Fatalf("full round: %s not bound (m4 %q, m6 %q)", b.counter, st.m4[b.ip4], st.m6[b.ip6])
		}
	}
	// 300 starts at once through the grouped path, dual-stack 10.42.x: every one bound, over more than one (capped)
	// round, and no round's batch may fail (a failure would fall back and still bind, hiding it).
	meterBindGroupCommit.Store(true)
	defer meterBindGroupCommit.Store(false)
	var batchErrs atomic.Int32
	realBatch := tryNativeMeterBindBatch
	tryNativeMeterBindBatch = func(bs []*meterBinding) error {
		err := realBatch(bs)
		if err != nil {
			batchErrs.Add(1)
			t.Errorf("a round of %d failed: %v", len(bs), err)
		}
		return err
	}
	defer func() { tryNativeMeterBindBatch = realBatch }()
	r0 := meterBindRounds.Load()
	var wg sync.WaitGroup
	for i := 0; i < 300; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			meterBindTap(fmt.Sprintf("sbx_g%03d", i), fmt.Sprintf("pt-g%03d", i), fmt.Sprintf("10.42.%d.%d", 150+i/200, 2+i%200))
		}(i)
	}
	wg.Wait()
	st, err = listMeterState()
	if err != nil {
		t.Fatal(err)
	}
	if n := batchErrs.Load(); n != 0 {
		t.Fatalf("%d grouped rounds failed", n)
	}
	for i := 0; i < 300; i++ {
		ip := fmt.Sprintf("10.42.%d.%d", 150+i/200, 2+i%200)
		c := st.m4[ip]
		if _, ok := st.counters[c]; c == "" || !ok || !strings.HasPrefix(c, fmt.Sprintf("eg_sbx_g%03d_", i)) {
			t.Fatalf("%s: bound to %q (counter present %v)", ip, c, ok)
		}
		if ip6, _ := l2iso.GuestIP6(ip); st.m6[ip6] != c {
			t.Fatalf("%s: IPv6 %s bound to %q, not %q", ip, ip6, st.m6[ip6], c)
		}
	}
	if rounds := meterBindRounds.Load() - r0; rounds < 2 {
		t.Fatalf("300 starts in %d round(s): the cap did not split them", rounds)
	}
	// One address already mapped to another counter: the whole batch rolls back.
	conflict := mk(4, "0000aa04")
	conflict.ip4 = bs[0].ip4
	fresh := mk(5, "0000aa05")
	if err := bindMeterNativeBatch([]*meterBinding{fresh, conflict}); err == nil {
		t.Fatal("a conflicting batch was accepted")
	}
	st, _ = listMeterState()
	if _, ok := st.counters[fresh.counter]; ok || st.m4[fresh.ip4] != "" {
		t.Fatalf("partial batch: %+v", st)
	}
}

// A round binds at most meterBindRoundMaxReqs starts, the leader's first; with flags.net_locks_create_first every
// queued start counts as a start, so a teardown waiting behind starts gets the meter lock only after all of them are
// bound, never at a round boundary.
func TestQueuedMeterStartsHoldOffTeardownsAndRoundsAreCapped(t *testing.T) {
	withMeterGroup(t, true)
	oldFirst, oldYield := netLocksCreateFirst.Load(), netLockMaxYield
	netLocksCreateFirst.Store(true)
	netLockMaxYield = 10 * time.Second
	t.Cleanup(func() { netLocksCreateFirst.Store(oldFirst); netLockMaxYield = oldYield })
	var createdN atomic.Int32
	var maxRound atomic.Int32
	tryNativeMeterBindBatch = func(bs []*meterBinding) error {
		time.Sleep(time.Millisecond)
		if int32(len(bs)) > maxRound.Load() {
			maxRound.Store(int32(len(bs)))
		}
		createdN.Add(int32(len(bs)))
		return nil
	}
	tryNativeMeterBind = func(*meterBinding) error { time.Sleep(time.Millisecond); createdN.Add(1); return nil }
	for trial := 0; trial < 10; trial++ {
		createdN.Store(0)
		n := 6
		if trial == 0 {
			n = meterBindRoundMaxReqs + 40 // more than one round's worth
		}
		meter.Lock() // a holder the starts queue behind
		var started atomic.Int32
		var wg sync.WaitGroup
		for i := 0; i < n; i++ {
			wg.Add(1)
			go func(i int) {
				defer wg.Done()
				started.Add(1)
				meterBindTap(fmt.Sprintf("sbx_q%d_%d", trial, i), fmt.Sprintf("pt-q%d-%d", trial, i), fmt.Sprintf("10.42.%d.%d", 40+i/200, 2+i%200))
			}(i)
		}
		for started.Load() < int32(n) {
			runtime.Gosched()
		}
		// Still holding the meter lock: every one of the n starts is queued and counted (none has a round yet).
		deadline := time.Now().Add(2 * time.Second)
		for {
			if q, _ := meter.queuedStarts(); q == n {
				break
			} else if time.Now().After(deadline) {
				meter.Unlock()
				t.Fatalf("trial %d: %d of %d queued starts counted while their round cannot hold the lock", trial, q, n)
			}
			runtime.Gosched()
		}
		var saw atomic.Int32
		td := make(chan struct{})
		go func() {
			meter.LockBehindStarts()
			saw.Store(createdN.Load())
			meter.Unlock()
			close(td)
		}()
		time.Sleep(2 * time.Millisecond)
		meter.Unlock()
		wg.Wait()
		<-td
		if got := saw.Load(); got != int32(n) {
			t.Fatalf("trial %d: the teardown took the meter lock with %d of %d queued starts bound", trial, got, n)
		}
		if q, _ := meter.queuedStarts(); q != 0 {
			t.Fatalf("trial %d: %d starts still counted", trial, q)
		}
	}
	if m := maxRound.Load(); m > meterBindRoundMaxReqs || m < 2 {
		t.Fatalf("largest round %d (cap %d)", m, meterBindRoundMaxReqs)
	}
}

// The round boundary itself, deterministically: a slow first round holds the meter lock (its commit blocks), a start
// queues and then a teardown waits behind starts. When the first round ends, the queued start's round must hold the
// lock before the teardown does.
func TestMeterTeardownWaitsForAQueuedStartAtTheRoundBoundary(t *testing.T) {
	withMeterGroup(t, true)
	oldFirst, oldYield := netLocksCreateFirst.Load(), netLockMaxYield
	netLocksCreateFirst.Store(true)
	netLockMaxYield = 10 * time.Second
	t.Cleanup(func() { netLocksCreateFirst.Store(oldFirst); netLockMaxYield = oldYield })
	tryNativeMeterBindBatch = func([]*meterBinding) error { return errors.New("one request per round here") }
	for trial := 0; trial < 10; trial++ {
		inFirst, releaseFirst := make(chan struct{}), make(chan struct{})
		var bCreated atomic.Bool
		tryNativeMeterBind = func(b *meterBinding) error {
			if strings.HasPrefix(b.sandboxID, "sbx_slow") {
				close(inFirst)
				<-releaseFirst // the first round's commit, holding the meter lock
			}
			if strings.HasPrefix(b.sandboxID, "sbx_next") {
				bCreated.Store(true)
			}
			return nil
		}
		aDone, bDone := make(chan struct{}), make(chan struct{})
		go func() {
			meterBindTap(fmt.Sprintf("sbx_slow%d", trial), fmt.Sprintf("pt-s%d", trial), "10.42.9.1")
			close(aDone)
		}()
		<-inFirst
		go func() {
			meterBindTap(fmt.Sprintf("sbx_next%d", trial), fmt.Sprintf("pt-n%d", trial), "10.42.9.2")
			close(bDone)
		}()
		for {
			meterBindQ.Lock()
			queued := len(meterBindQ.pending)
			meterBindQ.Unlock()
			if queued == 1 {
				break
			}
			runtime.Gosched()
		}
		if q, _ := meter.queuedStarts(); q != 1 {
			close(releaseFirst)
			t.Fatalf("trial %d: the queued start is not counted (%d)", trial, q)
		}
		var tdSawB atomic.Bool
		tdDone := make(chan struct{})
		go func() {
			meter.LockBehindStarts()
			tdSawB.Store(bCreated.Load())
			meter.Unlock()
			close(tdDone)
		}()
		time.Sleep(10 * time.Millisecond)
		close(releaseFirst)
		<-aDone
		<-bDone
		<-tdDone
		if !tdSawB.Load() {
			t.Fatalf("trial %d: the teardown took the meter lock at the round boundary, before the queued start's round", trial)
		}
	}
}
