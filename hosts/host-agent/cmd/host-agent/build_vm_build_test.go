package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

// The size of a template is what its superblock says, and that is the guest's to
// write: nothing it says makes the host read or keep more than its disk.
func TestExt4Size(t *testing.T) {
	const disk = 64 << 20
	sb := func(magic uint16, lo, hi, logBlock, incompat uint32) []byte {
		b := make([]byte, 2048)
		binary.LittleEndian.PutUint16(b[1024+56:], magic)
		for at, v := range map[int]uint32{4: lo, 24: logBlock, 96: incompat, 336: hi} {
			binary.LittleEndian.PutUint32(b[1024+at:], v)
		}
		return b
	}
	for _, c := range []struct {
		name string
		head []byte
		want int64
	}{
		{"a template", sb(0xEF53, 8192, 0, 2, 0x80), 32 << 20},
		{"all of the disk", sb(0xEF53, 16384, 0, 2, 0x80), disk},
		{"the high half without 64bit is no size", sb(0xEF53, 8192, 9, 2, 0), 32 << 20},
		{"one block more than the disk", sb(0xEF53, 16385, 0, 2, 0), 0},
		{"more than 64 bits of bytes", sb(0xEF53, 0xFFFFFFFF, 0xFFFFFFFF, 6, 0x80), 0},
		{"no blocks", sb(0xEF53, 0, 0, 2, 0), 0},
		{"blocks of 4 TiB", sb(0xEF53, 1, 0, 32, 0), 0},
		{"nothing written", make([]byte, 2048), 0},
		{"too short", make([]byte, 100), 0},
	} {
		p := filepath.Join(t.TempDir(), "disk")
		if err := os.WriteFile(p, c.head, 0o600); err != nil {
			t.Fatal(err)
		}
		if len(c.head) >= 2048 {
			if err := os.Truncate(p, disk); err != nil {
				t.Fatal(err)
			}
		}
		f, err := os.Open(p)
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		if got, err := ext4Size(f); got != c.want || (err == nil) != (c.want > 0) {
			t.Errorf("%s: %d, %v, want %d", c.name, got, err, c.want)
		}
	}
}

func TestTakeRootfs(t *testing.T) {
	if _, err := exec.LookPath("mkfs.ext4"); err != nil {
		t.Skip("needs e2fsprogs")
	}
	mk := func(t *testing.T) (disk, dst string) {
		dir := t.TempDir()
		disk, dst = filepath.Join(dir, "build-out.raw"), filepath.Join(dir, "templates", "x", "rootfs.ext4")
		if err := newDisk(disk, 64<<20); err != nil {
			t.Fatal(err)
		}
		if out, err := exec.Command("mkfs.ext4", "-q", "-F", "-O", "^has_journal", disk, "16M").CombinedOutput(); err != nil {
			t.Fatalf("%v: %s", err, out)
		}
		return disk, dst
	}
	t.Run("whole", func(t *testing.T) {
		disk, dst := mk(t)
		if err := takeRootfs(context.Background(), disk, dst); err != nil {
			t.Fatal(err)
		}
		if st, err := os.Stat(dst); err != nil || st.Size() != 16<<20 || st.Mode().Perm() != 0o644 {
			t.Errorf("%v, %v", st, err)
		}
	})
	t.Run("broken", func(t *testing.T) {
		disk, dst := mk(t)
		f, err := os.OpenFile(disk, os.O_WRONLY, 0)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.WriteAt(bytes.Repeat([]byte{0xAA}, 256<<10), 4096); err != nil {
			t.Fatal(err)
		}
		f.Close()
		if err := takeRootfs(context.Background(), disk, dst); err == nil || !strings.HasPrefix(err.Error(), "the build left a broken template") {
			t.Errorf("err = %v", err)
		}
		if _, err := os.Stat(dst); err == nil {
			t.Error("it is a template all the same")
		}
	})
	t.Run("another file in its place", func(t *testing.T) {
		for name, put := range map[string]func(of, at string) error{"a link": os.Symlink, "its other name": os.Link} {
			other, dst := mk(t)
			disk := other + ".raw"
			if err := put(other, disk); err != nil {
				t.Fatal(err)
			}
			if err := takeRootfs(context.Background(), disk, dst); err == nil {
				t.Errorf("%s was taken", name)
			}
			if st, err := os.Stat(other); err != nil || st.Size() != 64<<20 || st.Mode().Perm() != 0o600 {
				t.Errorf("%s: the file it is of changed: %v, %v", name, st, err)
			}
		}
	})
	t.Run("takes too much to look at", func(t *testing.T) {
		// Two files that say they have the same million blocks: 156 MB and a second for e2fsck.
		claims := func() (disk, dst string) {
			dir := t.TempDir()
			disk = filepath.Join(dir, "build-out.raw")
			script := filepath.Join(dir, "script")
			if err := errors.Join(newDisk(disk, 8<<30), os.WriteFile(script, []byte("write "+script+" a\nwrite "+script+" b\nfallocate a 1 1000000\ncopy_inode a b\n"), 0o600)); err != nil {
				t.Fatal(err)
			}
			for _, c := range [][]string{{"mkfs.ext4", "-q", "-F", "-O", "^has_journal", disk}, {"debugfs", "-w", "-f", script, disk}} {
				if out, err := exec.Command(c[0], c[1:]...).CombinedOutput(); err != nil {
					t.Fatalf("%v: %v: %s", c, err, out)
				}
			}
			return disk, filepath.Join(dir, "rootfs.ext4")
		}
		mem, limit := buildFsckMem, buildFsckTime
		t.Cleanup(func() { buildFsckMem, buildFsckTime = mem, limit })
		look := func() *exec.ExitError {
			t.Helper()
			disk, dst := claims()
			err := takeRootfs(context.Background(), disk, dst)
			var ended *exec.ExitError
			if !errors.As(err, &ended) {
				t.Fatalf("err = %v", err)
			}
			return ended
		}
		if e := look(); e.ExitCode() != 4 {
			t.Errorf("with room: %v, want the verdict of e2fsck", e)
		}
		buildFsckMem = 64 << 20
		if e := look(); e.ExitCode()&8 == 0 {
			t.Errorf("out of memory: %v, want an e2fsck that gave up", e)
		}
		buildFsckMem, buildFsckTime = mem, 100*time.Millisecond
		if e := look(); e.ExitCode() != -1 {
			t.Errorf("out of time: %v, want it killed", e)
		}
	})
	t.Run("cancelled", func(t *testing.T) {
		disk, dst := mk(t)
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		if err := takeRootfs(ctx, disk, dst); err == nil {
			t.Error("a cancelled build left a template")
		}
		if _, err := os.Stat(dst); err == nil {
			t.Error("it is a template all the same")
		}
	})
}

// What the control plane hears of a build in a VM: the log as the guest gave it,
// whatever the pieces it came in, and while it is quiet whether it does anything.
func TestFollowBuildVM(t *testing.T) {
	type post struct {
		Chunk    string
		Progress bool
	}
	var mu sync.Mutex
	var posts []post
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var p post
		_ = json.NewDecoder(r.Body).Decode(&p)
		mu.Lock()
		posts = append(posts, p)
		mu.Unlock()
	}))
	defer cp.Close()
	oldURL, oldPoll, oldBeat := cpURL, buildLogPollInterval, buildHeartbeatInterval
	defer func() { cpURL, buildLogPollInterval, buildHeartbeatInterval = oldURL, oldPoll, oldBeat }()
	cpURL, buildLogPollInterval, buildHeartbeatInterval = cp.URL, 5*time.Millisecond, time.Hour

	l := followBuildVM("tpl_x")
	var out bytes.Buffer
	enc := json.NewEncoder(&out)
	_ = enc.Encode(buildVMSays{Log: "STEP 1/2: FROM a\nline {\"two\"}\n"})
	_ = enc.Encode(buildVMSays{Log: "Authorization: Bearer abcdefghijklmnop1234567890\n"})
	out.WriteString("\n[12 bytes of output were too fast to follow]\n" + `og":"the end of a line"}` + "\n" + `{"log":"cut` + "\n")
	for _, b := range out.Bytes() {
		l.write([]byte{b})
	}
	l.stop()
	var all string
	for _, p := range posts {
		if all += p.Chunk; !p.Progress {
			t.Errorf("%+v is no progress", p)
		}
	}
	for _, want := range []string{"STEP 1/2: FROM a\nline {\"two\"}\n", "[12 bytes of output"} {
		if !strings.Contains(all, want) || !strings.Contains(l.logs(), want) {
			t.Errorf("%q is missing in %q, or in the log %q", want, all, l.logs())
		}
	}
	if strings.Contains(all+l.logs(), "abcdefghijklmnop") {
		t.Errorf("a token went out: %q", all)
	}

	posts, buildHeartbeatInterval = nil, 40*time.Millisecond
	l = followBuildVM("tpl_x")
	waitFor := func(n int) []post {
		for end := time.Now().Add(10 * time.Second); time.Now().Before(end); time.Sleep(time.Millisecond) {
			mu.Lock()
			got := append([]post(nil), posts...)
			mu.Unlock()
			if len(got) >= n {
				return got[:n]
			}
		}
		t.Fatal("no heartbeat")
		return nil
	}
	if got := waitFor(2); !reflect.DeepEqual(got, []post{{"", true}, {"", false}}) { // its start, then nothing
		t.Errorf("a quiet build's heartbeats are %+v", got)
	}
	n := len(waitFor(2))
	l.write([]byte(`{"moves":true}` + "\n"))
	moved := false
	for _, p := range waitFor(n + 4)[n:] {
		moved = moved || p.Progress
	}
	if l.stop(); !moved {
		t.Error("a build that works is one that hangs")
	}

	l = followBuildVM("")
	l.write(bytes.Repeat([]byte("x"), buildVMMaxLine+1))
	if len(l.line) != 0 {
		t.Errorf("%d bytes of a line without an end are kept", len(l.line))
	}
	for range 100 {
		l.write([]byte(strings.Repeat("y", 1000) + "\n"))
	}
	if l.stop(); len(l.logs()) != buildVMTail {
		t.Errorf("the log is %d bytes", len(l.logs()))
	}
}

// The steps the host does itself are progress, and a download as long as it brings bytes.
func TestTheHostsOwnStepsAreProgress(t *testing.T) {
	f := newFakeBuildVM(t)
	hostForBuildVMs(t)
	buildVMChecked.ok.Store(true)
	var mu sync.Mutex
	var beats []bool
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var p struct{ Progress bool }
		_ = json.NewDecoder(r.Body).Decode(&p)
		mu.Lock()
		beats = append(beats, p.Progress)
		mu.Unlock()
	}))
	defer cp.Close()
	oldURL, oldPoll, oldBeat, oldFetch := cpURL, buildLogPollInterval, buildHeartbeatInterval, fetchBuildContext
	defer func() {
		cpURL, buildLogPollInterval, buildHeartbeatInterval, fetchBuildContext = oldURL, oldPoll, oldBeat, oldFetch
	}()
	cpURL, buildLogPollInterval, buildHeartbeatInterval = cp.URL, 5*time.Millisecond, 100*time.Millisecond
	// The heartbeats from here on, once there are n.
	next := func(n int) []bool {
		mu.Lock()
		from := len(beats)
		mu.Unlock()
		for end := time.Now().Add(20 * time.Second); time.Now().Before(end); time.Sleep(time.Millisecond) {
			mu.Lock()
			got := append([]bool(nil), beats[from:]...)
			mu.Unlock()
			if len(got) >= n {
				return got
			}
		}
		t.Error("no heartbeat")
		return nil
	}
	count := func(all []bool) (yes int) {
		for _, b := range all {
			if b {
				yes++
			}
		}
		return yes
	}
	fetchBuildContext = func(_ context.Context, _, to string) error {
		part, err := os.Create(to + ".tmp")
		if err != nil {
			return err
		}
		defer part.Close()
		_ = part.Truncate(1 << 30) // a download in ranges: as long as it will be from the start
		stop, stopped := make(chan struct{}), make(chan struct{})
		go func() {
			defer close(stopped)
			for at := int64(1 << 29); ; at += 64 << 10 {
				select {
				case <-stop:
					return
				case <-time.After(10 * time.Millisecond):
					_, _ = part.WriteAt(bytes.Repeat([]byte("x"), 64<<10), at)
					_ = part.Sync()
				}
			}
		}()
		if got := next(6); count(got) < len(got)-1 {
			t.Errorf("a download that goes on: %v", got)
		}
		close(stop)
		<-stopped
		next(2)
		if got := next(4); count(got) != 0 {
			t.Errorf("one that stands still: %v", got)
		}
		return os.Rename(to+".tmp", to)
	}
	f.ready = func() bool {
		if got := next(4); count(got) != 1 {
			t.Errorf("a VM that starts, and takes long: %v", got)
		}
		return false
	}
	if _, err := buildTemplateInVM(context.Background(), buildVMRequest{Op: "template.build_from_context", TemplateID: "tpl_x"}, "key", filepath.Join(dataRoot, "x")); err == nil || !strings.Contains(err.Error(), "did not answer") {
		t.Errorf("err = %v", err)
	}
}

// A cancel while the host makes the tools ends that too: the only slot is free at once.
func TestACancelEndsTheMakingOfTheTools(t *testing.T) {
	newFakeBuildVM(t)
	hostForBuildVMs(t)
	buildVMChecked.ok.Store(true)
	made := filepath.Join(dataRoot, "started")
	mksquashfs(t, "touch "+made+"; sleep 30")
	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		for {
			if _, err := os.Stat(made); err == nil {
				cancel()
				return
			}
			time.Sleep(time.Millisecond)
		}
	}()
	t0 := time.Now()
	if _, err := buildTemplateInVM(ctx, buildVMRequest{Op: "template.build_from_spec"}, "", filepath.Join(dataRoot, "x")); !errors.Is(err, errBuildCancelled) {
		t.Errorf("err = %v", err)
	}
	if took := time.Since(t0); took > 20*time.Second || len(buildGate) != 0 {
		t.Errorf("it had the slot for %s, %d taken", took, len(buildGate))
	}

	// Nor does the VM's copy wait behind the disks of sandboxes.
	mksquashfs(t, `echo disk > "$2"`)
	for range reflinkGate.cap {
		if !reflinkGate.acquireWithin(false, time.Second) {
			t.Fatal("no slot")
		}
		defer reflinkGate.release(false)
	}
	jail := t.TempDir()
	t0 = time.Now()
	if err := putBuildTools(context.Background(), jail); err != nil || time.Since(t0) > 10*time.Second {
		t.Errorf("%v after %s", err, time.Since(t0))
	}
	if b, _ := os.ReadFile(filepath.Join(jail, "build-tools.ro.raw")); string(b) != "disk\n" {
		t.Errorf("the VM's tools are %q", b)
	}
}

// endsAfter is a context that ends once it was looked at so often.
type endsAfter struct {
	context.Context
	looks int
}

func (c *endsAfter) Err() error {
	if c.looks--; c.looks < 0 {
		return context.Canceled
	}
	return nil
}

func TestACancelEndsACopyAndAHash(t *testing.T) {
	from, to := filepath.Join(t.TempDir(), "from"), filepath.Join(t.TempDir(), "to")
	if err := newDisk(from, 100<<20); err != nil {
		t.Fatal(err)
	}
	if err := copyFileTo(&endsAfter{context.Background(), 1}, from, to, 0o600); err == nil {
		t.Error("the copy went on to its end")
	}
	if st, err := os.Stat(to); err != nil || st.Size() >= 100<<20 {
		t.Errorf("%v, %v", st, err)
	}
	if sum, err := fileSHA256(&endsAfter{context.Background(), 1}, from); err == nil {
		t.Errorf("the hash went on to its end: %s", sum)
	}
	to += "-whole"
	if err := copyFileTo(context.Background(), from, to, 0o600); err != nil {
		t.Fatal(err)
	}
	if st, err := os.Stat(to); err != nil || st.Size() != 100<<20 {
		t.Errorf("%v, %v", st, err)
	}
}

// What an agent that was ended while it made the tools left goes with the next look.
func TestHalfMadeToolsGo(t *testing.T) {
	hostForBuildVMs(t)
	dir := filepath.Join(dataRoot, "builds")
	half := func() {
		_ = os.MkdirAll(filepath.Join(dir, buildToolsStage+"1", "x"), 0o755)
		_ = os.WriteFile(filepath.Join(dir, buildToolsStage+"1.sqfs"), nil, 0o600)
	}
	for _, when := range []string{"made", "there already"} {
		half()
		disk, err := ensureBuildTools(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		if left, _ := filepath.Glob(filepath.Join(dir, buildToolsStage+"*")); len(left) != 0 {
			t.Errorf("%s: left %v", when, left)
		}
		if _, err := os.Stat(disk); err != nil {
			t.Errorf("%s: %v", when, err)
		}
	}
}

// Only a whole result that says it worked makes a template.
func TestOnlyAWholeResultIsABuild(t *testing.T) {
	if _, err := exec.LookPath("mkfs.ext4"); err != nil {
		t.Skip("needs e2fsprogs")
	}
	follow := followBuildVM("")
	defer follow.stop()
	for said, want := range map[string]string{
		`{"Logs":"all","OK":true}`: "",
		"":                         "without its result",
		`{"Logs":"al`:              "without its result",
		"null":                     "without its result",
		`{"Logs":"all"}`:           "without its result",
		`{"Logs":"all","OK":true,"Error":"step 3"}`: "step 3",
	} {
		dir := t.TempDir()
		disk, dst := filepath.Join(dir, buildVMOut), filepath.Join(dir, "rootfs.ext4")
		if err := newDisk(disk, 16<<20); err != nil {
			t.Fatal(err)
		}
		if out, err := exec.Command("mkfs.ext4", "-q", "-F", disk).CombinedOutput(); err != nil {
			t.Fatalf("%v: %s", err, out)
		}
		_, err := buildVMOutcome([]byte(said), takeBuild(context.Background(), []byte(said), disk, dst), 64, follow)
		if (err == nil) != (want == "") || !strings.Contains(fmt.Sprint(err), want) {
			t.Errorf("%q: %v", said, err)
		}
		if _, there := os.Stat(dst); (there == nil) != (want == "") {
			t.Errorf("%q: a template: %v", said, there == nil)
		}
	}
}

// In the guest only what the build started counts as its work.
func TestOnlyTheBuildsWorkIsProgressInTheGuest(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("needs /proc")
	}
	if os.Getpid() == 1 {
		t.Skip("what others let go of is a child of process 1")
	}
	defer func() { inBuildVM = nil; forgetBuildProgress("tpl_g") }()
	inBuildVM = &buildVMGuest{init: os.Getppid()}
	burn := func() {
		for end := time.Now().Add(100 * time.Millisecond); time.Now().Before(end); {
		}
	}
	still := exec.Command("sleep", "60")
	if err := still.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = still.Process.Kill(); _ = still.Wait() }()
	time.Sleep(200 * time.Millisecond)
	buildMadeProgress("tpl_g")
	if burn(); buildMadeProgress("tpl_g") {
		t.Error("what this agent does is the build's work")
	}

	// One of the VM's services, and a container: neither is this process's child.
	dir := t.TempDir()
	alone := func(name string) {
		pid, err := exec.Command("sh", "-c", `cp "$(command -v sh)" "$0" && { setsid "$0" -c "while :; do :; done" >&- 2>&- & echo $!; }`, filepath.Join(dir, name)).Output()
		if err != nil {
			t.Fatal(err)
		}
		n, _ := strconv.Atoi(strings.TrimSpace(string(pid)))
		t.Cleanup(func() { _ = syscall.Kill(n, syscall.SIGKILL) })
		if time.Sleep(200 * time.Millisecond); n == 0 || readPPID(n) == os.Getpid() {
			t.Fatalf("%s: %d is this process's child", name, n)
		}
		inBuildVM.init = readPPID(n)
	}
	alone("pt-guard")
	buildMadeProgress("tpl_g")
	if time.Sleep(200 * time.Millisecond); buildMadeProgress("tpl_g") {
		t.Error("what a service of the VM does is the build's work")
	}
	alone("conmon")
	buildMadeProgress("tpl_g")
	if time.Sleep(200 * time.Millisecond); !buildMadeProgress("tpl_g") {
		t.Error("a container that works is a build that hangs")
	}
	forgetBuildProgress("tpl_g")
	inBuildVM.init = -1
	buildMadeProgress("tpl_g")

	busy := exec.Command("sh", "-c", "while :; do :; done")
	if err := busy.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = busy.Process.Kill(); _ = busy.Wait() }()
	if time.Sleep(200 * time.Millisecond); !buildMadeProgress("tpl_g") {
		t.Error("a build that works is one that hangs")
	}
}

// Without an object store a build beside VMs says so before anything else, as ever.
func TestWithoutAnObjectStore(t *testing.T) {
	old, oldRoot := s3Client, dataRoot
	t.Cleanup(func() { s3Client, dataRoot = old, oldRoot })
	s3Client, dataRoot = nil, t.TempDir()
	t.Setenv("PATH", dataRoot) // it prunes
	t.Setenv("PT_BUILD_VM", "")
	logs, err := buildTemplateFromContext(context.Background(), "", "", "x", "key", "", "", nil, nil, buildEnv{}, 0, 0, filepath.Join(dataRoot, "x"))
	if logs != "" || err == nil || err.Error() != "S3 not configured on this host" {
		t.Errorf("%q, %v", logs, err)
	}
}

// What a build came to, from the guest's last word or from what became of its VM. The
// guest is not trusted to keep a token out of it.
func TestBuildVMOutcome(t *testing.T) {
	follow := followBuildVM("")
	follow.write([]byte("what it had said\n"))
	defer follow.stop()
	said := func(r buildVMResult) []byte { b, _ := json.Marshal(r); return b }
	const token = "password=hunter2hunter2"
	exit := func(b []byte) error { return &buildVMExit{Code: 1, Result: b} }
	for _, c := range []struct {
		name            string
		said            []byte
		err             error
		log, fails, not string
	}{
		{"it worked", said(buildVMResult{Logs: "all " + token, OK: true}), nil, "all password=<REDACTED>", "", "hunter2"},
		{"a step failed", nil, exit(said(buildVMResult{Logs: "log " + token, Error: "step 3: " + token})), "log password=<REDACTED>", "step 3: password=<REDACTED>", "hunter2"},
		{"no memory", nil, exit(said(buildVMResult{Logs: "x", Error: "killed", OutOfMemory: true})), "x", buildMemoryPrefix, "killed"},
		{"no disk", nil, exit(said(buildVMResult{Logs: "No space left on device", Error: "exit 1"})), "No space", "of which it can use 64 GiB: exit 1", "\x00"},
		{"no last word", nil, exit([]byte("sh: " + token)), "what it had said", "exit code 1: sh: password=<REDACTED>", "hunter2"},
		{"its VM died", nil, errBuildVMDied, "what it had said", errBuildVMDied.Error(), "\x00"},
		{"cancelled at its end", said(buildVMResult{Logs: "all"}), errBuildCancelled, "all", errBuildCancelled.Error(), "\x00"},
	} {
		logs, err := buildVMOutcome(c.said, c.err, 64, follow)
		if (err == nil) != (c.fails == "") || !strings.Contains(logs, c.log) || !strings.Contains(fmt.Sprint(err), c.fails) || strings.Contains(fmt.Sprint(logs, err), c.not) {
			t.Errorf("%s: %q, %v", c.name, logs, err)
		}
	}
}

// On a host that builds in VMs a cancel reaches a build that still waits, and nothing the
// host says it can do needs the old way.
func TestHostThatBuildsInVMs(t *testing.T) {
	t.Setenv("PT_BUILD_VM", "1")
	t.Setenv(buildRootlessEnv, "1")
	if _, _, err := startBuilder(context.Background(), "tpl_r", "nixpacks"); err == nil {
		t.Error("a builder this agent does not know is not refused")
	}
	withAgentUID(t, 0)
	if registryLoginCapability() != registryLoginWireVersion {
		t.Errorf("registryLoginV %d", registryLoginCapability())
	}
	if s, df, err := startBuildStore(ownStore, ownStoreFence+"docker/Dockerfile", nil); s != nil || df != "docker/Dockerfile" || err != nil {
		t.Errorf("a store of its own: %v, %q, %v", s, df, err)
	}

	for range cap(buildGate) {
		buildGate <- struct{}{}
	}
	defer func() {
		for range cap(buildGate) {
			<-buildGate
		}
	}()
	b, done, err := startBuilder(context.Background(), "tpl_wait", "")
	if err != nil {
		t.Fatal(err)
	}
	defer done()
	time.AfterFunc(20*time.Millisecond, func() { cancelTemplateBuild("tpl_wait") })
	if _, err := buildTemplateInVM(b.ctx, buildVMRequest{TemplateID: "tpl_wait"}, "", "/nowhere"); !errors.Is(err, errBuildCancelled) {
		t.Errorf("err = %v", err)
	}
}

// The login of an image goes to the guest in the build's request, and only one that is
// for this image.
func TestLoginGoesToTheGuest(t *testing.T) {
	old := askRegistryLogin
	t.Cleanup(func() { askRegistryLogin = old })
	login, asked := registryLogin{"r.test/a", "u", "p4ss"}, 0
	askRegistryLogin = func(_ context.Context, _, command string) (registryLogin, error) {
		if asked++; command != "cmd_1" {
			t.Errorf("asked for %q", command)
		}
		return login, nil
	}
	var got buildVMRequest
	b, err := buildVMRequest{Image: "r.test/a:1", LoginOf: "cmd_1"}.forGuest(context.Background())
	if err != nil || json.Unmarshal(b, &got) != nil || got.Login == nil || *got.Login != login || asked != 1 {
		t.Errorf("%s, %v, asked %d times", b, err, asked)
	}
	if b, err := (buildVMRequest{Image: "r.test/b:1", LoginOf: "cmd_1"}).forGuest(context.Background()); err == nil || strings.Contains(string(b)+err.Error(), login.Password) {
		t.Errorf("a login for another repository: %s, %v", b, err)
	}
	if b, err := (buildVMRequest{Image: "r.test/a:1"}).forGuest(context.Background()); err != nil || strings.Contains(string(b), login.Password) || asked != 2 {
		t.Errorf("a build without a login: %s, %v", b, err)
	}
}

// The token of a repository is asked for when the guest is there, and goes to it in the
// same request. A build that is cancelled does not wait for one.
func TestRepoTokenGoesToTheGuest(t *testing.T) {
	var asked atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		asked.Add(1)
		var q struct{ CommandID string }
		_ = json.NewDecoder(r.Body).Decode(&q)
		if q.CommandID != "cmd_1" {
			w.WriteHeader(http.StatusConflict)
			_, _ = io.WriteString(w, `{"error":"the repository is not connected any more"}`)
			return
		}
		_, _ = io.WriteString(w, `{"token":"t0ken"}`)
	}))
	defer srv.Close()
	withTestEnv(t, srv.URL)
	sealed := json.RawMessage(`{"v":1}`)
	guestGets := func(ctx context.Context, r repoToken) (string, error) {
		b, err := buildVMRequest{Repo: "https://git.test/a", RepoToken: r}.forGuest(ctx)
		var got buildVMRequest
		if err == nil {
			err = json.Unmarshal(b, &got)
		}
		return got.Token, err
	}
	if got, err := guestGets(context.Background(), repoTokenOf("cmd_1", "", sealed)); got != "t0ken" || err != nil || asked.Load() != 1 {
		t.Errorf("%q, %v, asked %d times", got, err, asked.Load())
	}
	if got, err := guestGets(context.Background(), repoTokenOf("cmd_1", "given", nil)); got != "given" || err != nil || asked.Load() != 1 {
		t.Errorf("a token that came with the command: %q, %v, asked %d times", got, err, asked.Load())
	}
	if _, err := guestGets(context.Background(), repoTokenOf("cmd_2", "", sealed)); err == nil || err.Error() != "the repository is not connected any more" {
		t.Errorf("a refusal: %v", err)
	}
	gone, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := guestGets(gone, repoTokenOf("cmd_1", "", sealed)); !errors.Is(err, context.Canceled) {
		t.Errorf("a cancelled build: %v", err)
	}
}

// The guest pulls with it over https only, and it is in no argument, no environment and
// no file.
func TestGuestPullsWithTheLogin(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("needs files in memory")
	}
	old := askRegistryLogin
	t.Cleanup(func() { askRegistryLogin, inBuildVM = old, nil })
	dir := t.TempDir()
	podman := "#!/bin/sh\nenv > " + dir + "/env\necho \"$*\" > " + dir + "/args\ncat /proc/self/fd/3 > " + dir + "/auth\n[ ! -e " + dir + "/refuse ] || { echo 'unauthorized: MARKED' >&2; exit 125; }\n"
	if err := os.WriteFile(filepath.Join(dir, "podman"), []byte(podman), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+":"+os.Getenv("PATH"))
	login := registryLogin{"r.test/a", "u", "p4ss"}
	askRegistryLogin = func(context.Context, string, string) (registryLogin, error) { return login, nil }
	inBuildVM = &buildVMGuest{say: func(buildVMSays) {}, memory: dir}

	if err := pullWithLogin(context.Background(), "tpl_x", "this build", "r.test/a:1", nil, nil); err != nil {
		t.Fatal(err)
	}
	read := func(name string) string { b, _ := os.ReadFile(filepath.Join(dir, name)); return string(b) }
	if read("auth") != string(login.authFile()) {
		t.Errorf("podman got the login %q", read("auth"))
	}
	if env := read("env"); !strings.Contains(env, "HTTP_PROXY=http://127.0.0.1:0\n") || strings.Contains(env+read("args"), "p4ss") {
		t.Errorf("args %q, env:\n%s", read("args"), env)
	}
	if args := read("args"); !strings.Contains(args, "--tls-verify=true") || !strings.HasSuffix(args, " docker://r.test/a:1\n") {
		t.Errorf("args %q", args)
	}
	if err := os.WriteFile(filepath.Join(dir, "refuse"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := pullWithLogin(context.Background(), "tpl_x", "this build", "r.test/a:1", nil, nil); err == nil || err.Error() != pullRefused+"r.test/a:1" {
		t.Errorf("a login the registry refuses: %v", err)
	}
}

// The guest says all of a log and nothing else, and what it keeps from the image is
// never on a disk.
func TestBuildVMGuest(t *testing.T) {
	var said []buildVMSays
	inBuildVM = &buildVMGuest{say: func(s buildVMSays) { said = append(said, s) }, memory: t.TempDir()}
	defer func() { inBuildVM = nil }()
	long := strings.Repeat("ä€𝄞 and so on\n", 5000)
	sink := buildLogSink("tpl_x")
	sink([]byte(long))
	var all string
	for _, s := range said {
		if all += s.Log; len(s.Log) > 16<<10 {
			t.Errorf("a piece of %d bytes", len(s.Log))
		}
	}
	if all != long {
		t.Error("the log is not what was logged")
	}
	if got := bakeOutArgs("/dev/vdx"); !reflect.DeepEqual(got, []string{"--out", "/dev/vdx"}) {
		t.Errorf("the bake gets %v", got)
	}

	work := t.TempDir()
	df := filepath.Join(work, "Dockerfile")
	if err := os.WriteFile(df, []byte("FROM a\nRUN b\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	args, err := buildEnv{Vars: map[string]string{"A": "1"}, Key: strings.Repeat("a", 16)}.apply(df, work, nil)
	if err != nil || len(args) != 2 || !strings.Contains(args[1], "src="+inBuildVM.memory+"/") {
		t.Errorf("the variables' file: %v, %v", args, err)
	}
}

// A build that keeps a folder: the guest packs it on its disk, and the host uploads as much of
// that as the guest says, unread, and makes no template.
func TestSiteOfABuildVM(t *testing.T) {
	h := newSiteHost(t)
	f := newFakeBuildVM(t)
	hostForBuildVMs(t)
	t.Setenv(buildRootlessEnv, "")
	const packed = "a packed site"
	for _, c := range []struct {
		name   string
		res    buildVMResult
		linked bool // the disk is a link to another file by then
		says   string
	}{
		{name: "a site", res: buildVMResult{OK: true, Logs: "1 files", SiteBytes: int64(len(packed))}},
		{name: "none", res: buildVMResult{OK: true}, says: "the build left no site"},
		{name: "a size below nothing", res: buildVMResult{OK: true, SiteBytes: -1}, says: "the build left no site"},
		{name: "one over the limit", res: buildVMResult{OK: true, SiteBytes: siteMaxPacked + 1}, says: "the build left no site"},
		{name: "a file of the host's", res: buildVMResult{OK: true, SiteBytes: 4}, linked: true, says: "too many levels of symbolic links"},
		{name: "the owner's mistake", res: buildVMResult{Error: siteRefused + "there is no folder \"dist\" in the build.", SiteBytes: 4}, says: siteRefused},
	} {
		buildVMChecked.ok.Store(true)
		f.stdin = ""
		code := 0
		if !c.res.OK {
			code = 1
		}
		said, _ := json.Marshal(c.res)
		out := guestOutput(`{"ready":true}`+"\n", string(said), code)
		f.logs = func(r buildVMReq) (buildVMResp, error) {
			disk := filepath.Join(dataRoot, "vms", f.booted[len(f.booted)-1], buildVMOut)
			if c.linked {
				_ = os.Remove(disk)
				_ = os.Symlink("/etc/hostname", disk)
			} else if d, err := os.OpenFile(disk, os.O_WRONLY, 0); err != nil {
				t.Error(err)
			} else {
				if st, _ := d.Stat(); st.Size() != siteDiskBytes {
					t.Errorf("%s: a disk of %d bytes", c.name, st.Size())
				}
				_, _ = d.WriteString(packed)
				d.Close()
			}
			return out(r)
		}
		done, says := h.build(t, "dist", nil)
		if c.says == "" && says != "" || c.says != "" && !strings.Contains(says, c.says) || c.says == siteRefused && !strings.HasPrefix(says, siteRefused) {
			t.Errorf("%s: %q", c.name, says)
		}
		if c.says == "" {
			if len(h.got) != 1 || string(h.got[0]) != packed || len(h.asked) != 1 {
				t.Errorf("%s: uploaded %q, asked %v", c.name, h.got, h.asked)
			}
		} else if len(h.got)+len(h.asked) != 0 {
			t.Errorf("%s: uploaded %q, asked %v", c.name, h.got, h.asked)
		}
		var req buildVMRequest
		if err := json.Unmarshal([]byte(f.stdin), &req); err != nil || req.StaticDir != "dist" || req.Dockerfile != "" {
			t.Errorf("%s: the guest was told %+v, %v", c.name, req, err)
		}
		if b, _ := json.Marshal(done); strings.Contains(string(b), madeUpRight) || h.podman() != "" {
			t.Errorf("%s: %s, on the host: %s", c.name, b, h.podman())
		}
	}
}

// The guest's half: the folder comes out of its own podman and goes to the disk, and nobody is
// asked for anything.
func TestSiteInTheGuest(t *testing.T) {
	h := newSiteHost(t)
	inBuildVM = &buildVMGuest{say: func(buildVMSays) {}, memory: t.TempDir()}
	defer func() { inBuildVM = nil }()
	stream := filepath.Join(t.TempDir(), "folder.tar")
	if err := os.WriteFile(stream, siteTar(t, siteEntry{name: "index.html", body: "home"}, siteEntry{name: ".env", body: "x"}), 0o600); err != nil {
		t.Fatal(err)
	}
	bin := t.TempDir()
	if err := os.WriteFile(filepath.Join(bin, "podman"), []byte("#!/bin/sh\n[ \"$1\" != cp ] || cat '"+stream+"'\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
	disk := filepath.Join(t.TempDir(), "disk")
	if err := newDisk(disk, 1<<20); err != nil {
		t.Fatal(err)
	}
	s := &siteFolder{dir: "dist", disk: disk}
	logs, err := s.keep(context.Background(), "tpl_x", "tag", t.TempDir(), nil, nil, nil)
	if err != nil || !strings.Contains(logs, "1 files") || s.size == 0 {
		t.Fatalf("%v, %d bytes: %s", err, s.size, logs)
	}
	b, err := os.ReadFile(disk)
	if err != nil || len(b) != 1<<20 {
		t.Fatalf("the disk is %d bytes: %v", len(b), err)
	}
	if got := unpacked(t, b[:s.size]); len(got) != 1 || got["index.html"] != "home" {
		t.Errorf("the site is %v", got)
	}
	if h.podman() != "" || len(h.asked) != 0 {
		t.Errorf("the host's podman ran %q, asked %v", h.podman(), h.asked)
	}
}
