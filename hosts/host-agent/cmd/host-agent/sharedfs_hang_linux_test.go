package main

import (
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// As the load of TestSharedfsClientKilledInItsOwnSync the test binary adds to
// a file under a lock, again and again: each unlock has the client sync its
// own mount.
func init() {
	path := os.Getenv("PT_TEST_LOCK_LOAD")
	if path == "" {
		return
	}
	f, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE, 0o644)
	if err != nil {
		os.Exit(1)
	}
	for i := 0; ; i++ {
		lk := unix.Flock_t{Type: unix.F_WRLCK, Start: int64(i % 4), Len: 1}
		if unix.FcntlFlock(f.Fd(), unix.F_OFD_SETLKW, &lk) != nil {
			os.Exit(0)
		}
		f.WriteAt([]byte("x"), int64(i%4))
		lk.Type = unix.F_UNLCK
		unix.FcntlFlock(f.Fd(), unix.F_OFD_SETLKW, &lk)
	}
}

func TestSharedfsStatusDying(t *testing.T) {
	for _, c := range []struct {
		name, status string
		want         bool
	}{
		{"runs", "Name:\tpt-sharedfs\nState:\tS (sleeping)\nSigPnd:\t0000000000000000\nShdPnd:\t0000000000000000\n", false},
		{"runs, another signal waits", "Name:\tpt-sharedfs\nState:\tR (running)\nSigPnd:\t0000000000004000\nShdPnd:\t0000000000000000\n", false},
		{"main thread gone", "Name:\tpt-sharedfs\nState:\tZ (zombie)\nThreads:\t2\nSigPnd:\t0000000000000000\nShdPnd:\t0000000000000000\n", true},
		{"main thread waits in the kernel", "Name:\tpt-sharedfs\nState:\tD (disk sleep)\nSigPnd:\t0000000000000100\nShdPnd:\t0000000000000000\n", true},
		{"killed just now", "Name:\tpt-sharedfs\nState:\tS (sleeping)\nSigPnd:\t0000000000000000\nShdPnd:\t0000000000000100\n", true},
		{"its pid is another program's now", "Name:\tbash\nState:\tZ (zombie)\n", false},
	} {
		if got := sharedfsStatusDying(c.status, sharedfsStat(os.Getpid()), "pt-sharedfs"); got != c.want {
			t.Errorf("%s: dying = %v", c.name, got)
		}
	}
	const status = "Name:\tpt-sharedfs\nState:\tD (disk sleep)\nSigPnd:\t0000000000004000\nShdPnd:\t0000000000000000\n"
	if stat := strings.Fields("D 1 77 77 0 -1 4194564 0"); !sharedfsStatusDying(status, stat, "pt-sharedfs") {
		t.Error("a client that closes its files as it exits is not taken for a dying one")
	}
}

// abortAtCleanup ends the connection of the mount at dir when the test ends:
// whatever happens, nobody waits in it then. The open root keeps its number
// from going to another mount of this machine meanwhile.
func abortAtCleanup(t *testing.T, dir string) {
	t.Helper()
	fd, err := unix.Open(dir, unix.O_PATH|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		t.Fatal(err)
	}
	conn := sharedfsMountAt(dir).conn
	t.Cleanup(func() {
		os.WriteFile("/sys/fs/fuse/connections/"+conn+"/abort", []byte("1"), 0)
		unix.Close(fd)
	})
}

// silentMount mounts a FUSE at dir whose server says hello and then answers
// nothing, as one that waits for itself. It returns how often it was
// asked.
func silentMount(t *testing.T, dir string) *atomic.Int32 {
	t.Helper()
	if os.Geteuid() != 0 {
		t.Skip("needs root to mount FUSE")
	}
	fd, err := unix.Open("/dev/fuse", unix.O_RDWR|unix.O_CLOEXEC, 0)
	if err != nil {
		t.Skip("needs /dev/fuse: ", err)
	}
	if !sharedfsMounted(dir) { // else it would wait in that one
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := unix.Mount("silent", dir, "fuse.silent", 0, fmt.Sprintf("fd=%d,rootmode=40000,user_id=0,group_id=0", fd)); err != nil {
		unix.Close(fd)
		t.Skip("cannot mount FUSE here: ", err)
	}
	t.Cleanup(func() { unix.Unmount(dir, unix.MNT_DETACH) })
	abortAtCleanup(t, dir)
	asked := new(atomic.Int32)
	hello := make(chan struct{})
	go func() {
		defer unix.Close(fd)
		b := make([]byte, 1<<20+4096)
		for {
			n, err := unix.Read(fd, b)
			if err == unix.EINTR || err == unix.ENOENT {
				continue
			}
			if err != nil || n < 40 {
				return // aborted
			}
			switch binary.NativeEndian.Uint32(b[4:]) {
			case 26: // INIT
				out := make([]byte, 16+64)
				binary.NativeEndian.PutUint32(out, uint32(len(out)))
				copy(out[8:16], b[8:16])
				binary.NativeEndian.PutUint32(out[16:], 7)
				binary.NativeEndian.PutUint32(out[20:], 31)
				binary.NativeEndian.PutUint32(out[36:], 1<<17) // max_write
				unix.Write(fd, out)
				close(hello)
			case 17: // STATFS
				asked.Add(1)
			}
		}
	}()
	<-hello
	return asked
}

func hangRig(t *testing.T) {
	t.Helper()
	root, bin, metad := dataRoot, sharedfsBin, sharedfsMetad
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot, sharedfsBin, sharedfsMetad = root, bin, metad })
}

// isReportedHung: the heartbeat says after a minute that vol does not answer, and
// not before.
func isReportedHung(t *testing.T, vol string) {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	sharedfsMetad = l.Addr().String()
	for want := range 2 {
		if want > 0 {
			sharedfsQuestionsMu.Lock()
			sharedfsQuestions[sharedfsMountAt(sharedfsRoot(vol)).id].since = time.Now().Add(-sharedfsDownGrace)
			sharedfsQuestionsMu.Unlock()
		}
		sharedfsMeasure(map[string]bool{vol: true})
		if n := sharedfsHealthBeat()["hung"]; n != want {
			t.Fatalf("hung = %v, want %d", n, want)
		}
	}
}

// A client that lives and does not answer: every look finds the one question
// open and waits for that, so no look leaves another thread behind; after a
// minute the heartbeat says so.
func TestSharedfsAsksASilentMountOnce(t *testing.T) {
	hangRig(t)
	root := sharedfsRoot("vol_silent")
	asked := silentMount(t, root)
	for range 3 {
		if sharedfsDeadMount(root) {
			t.Fatal("a mount that does not answer was taken for a dead one")
		}
	}
	if n := asked.Load(); n != 1 {
		t.Fatalf("the mount was asked %d times, want 1", n)
	}
	isReportedHung(t, "vol_silent")
	sharedfsMetad = "127.0.0.1:1"
	sharedfsMeasure(map[string]bool{"vol_silent": true})
	if n := sharedfsHealthBeat()["hung"]; n != 0 {
		t.Fatalf("hung = %v with no metad to reach, want 0: that has an alarm of its own", n)
	}
	if n := asked.Load(); n != 1 {
		t.Fatalf("the mount was asked %d times, want 1", n)
	}
}

// fakeClients has the test binary stand in for the client: it serves nothing.
// The function it returns starts one in the volume's slot a.
func fakeClients(t *testing.T) func(vol string) *exec.Cmd {
	t.Helper()
	hangRig(t)
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	sharedfsBin = filepath.Join(t.TempDir(), "pt-sharedfs")
	b, _ := os.ReadFile(self)
	if err := os.WriteFile(sharedfsBin, b, 0o755); err != nil {
		t.Fatal(err)
	}
	return func(vol string) *exec.Cmd { return fakeClient(t, vol) }
}

// fakeClient has the volume's slot a, and has mounted what is there.
func fakeClient(t *testing.T, vol string) *exec.Cmd {
	t.Helper()
	c := exec.Command(sharedfsBin, "mount", sharedfsSlotRoot(vol, sharedfsSlotA))
	c.Env = append(os.Environ(), "PT_TEST_FAKE_SHAREDFS=sleep")
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Process.Kill(); c.Wait() })
	started(vol, c.Process.Pid)
	sharedfsNoteServed(vol, sharedfsSlotA)
	return c
}

// started writes down what a start does: pid is the client in the volume's slot
// a, and what it mounts nobody has seen.
func started(vol string, pid int) {
	os.WriteFile(sharedfsSlotPidFile(vol, sharedfsSlotA), []byte(strconv.Itoa(pid)), 0o600)
	os.WriteFile(sharedfsServedFile(vol, sharedfsSlotA), []byte(sharedfsProcessLine(pid)), 0o600)
}

// killed kills c, which stays: nobody reaps it.
func killed(t *testing.T, vol string, c *exec.Cmd) {
	t.Helper()
	c.Process.Kill()
	for i := 0; sharedfsDying(vol, sharedfsSlotA) != c.Process.Pid; i++ {
		if i > 200 {
			t.Fatalf("the killed client %d is not taken for a dying one", c.Process.Pid)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func waits(root string) bool {
	_, answered, _ := sharedfsAsk(root, 200*time.Millisecond)
	return !answered
}

// A client that ends by itself while its mount is taken down: that is no
// error, and no mount is left.
func TestSharedfsTakesDownTheMountOfAClientThatGoes(t *testing.T) {
	client := fakeClients(t)
	for i := range 60 {
		vol := fmt.Sprint("vol_goes", i)
		root := sharedfsSlotRoot(vol, sharedfsSlotA)
		silentMount(t, root)
		c := client(vol)
		killed(t, vol, c)
		go func() {
			time.Sleep(time.Duration(i) * 20 * time.Microsecond)
			c.Process.Wait() // from here on it is gone
		}()
		if err := sharedfsTakeDown(vol, sharedfsSlotA, sharedfsGoneWait); err != nil {
			t.Errorf("try %d: %v", i, err)
		}
		if sharedfsMountAt(root).id != "" {
			t.Errorf("try %d: the mount is still there", i)
		}
	}
}

// Only the mount of the client that died is aborted: not one a live client
// has the slot of, not what is mounted over it, not another volume's.
func TestSharedfsAbortsOnlyTheDeadClientsMount(t *testing.T) {
	client := fakeClients(t)
	silent := func(vol string) string {
		root := sharedfsSlotRoot(vol, sharedfsSlotA)
		silentMount(t, root)
		if _, answered, _ := sharedfsAsk(root, 100*time.Millisecond); answered {
			t.Fatal("the silent mount answers")
		}
		return root
	}

	root, other := silent("vol_dead"), silent("vol_other")
	dead := client("vol_dead")
	client("vol_other")
	if pid := sharedfsDying("vol_dead", sharedfsSlotA); pid != 0 {
		t.Fatalf("the client %d runs and is taken for a dead one", pid)
	}
	killed(t, "vol_dead", dead)
	pid := dead.Process.Pid

	pidFile, noted := sharedfsSlotPidFile("vol_dead", sharedfsSlotA), sharedfsServedFile("vol_dead", sharedfsSlotA)
	was, err := os.ReadFile(noted)
	if err != nil {
		t.Fatal(err)
	}
	next := client("vol_dead") // a newer client has the slot now
	if err := sharedfsAbort("vol_dead", sharedfsSlotA, pid); err == nil || !waits(root) {
		t.Fatalf("aborted the mount of a slot that a newer client (pid %d) has: %v", next.Process.Pid, err)
	}
	os.WriteFile(pidFile, []byte(strconv.Itoa(pid)), 0o600)
	os.WriteFile(noted, was, 0o600)
	if err := unix.Mount("over", root, "tmpfs", 0, ""); err != nil {
		t.Fatal(err)
	}
	if err := sharedfsAbort("vol_dead", sharedfsSlotA, pid); err == nil {
		t.Fatal("aborted what lies over the mount")
	}
	unix.Unmount(root, 0)
	if !waits(root) {
		t.Fatal("the dead client's mount was aborted from under another one")
	}

	go func() { // it goes once its mount is aborted
		for i := 0; i < 400 && waits(root); i++ {
		}
		dead.Process.Wait() // not Cmd.Wait: that is the cleanup's
	}()
	if err := sharedfsTakeDown("vol_dead", sharedfsSlotA, sharedfsGoneWait); err != nil {
		t.Fatal(err)
	}
	if sharedfsMountAt(root).id != "" {
		t.Fatal("the dead client's mount is still there")
	}
	if !waits(other) {
		t.Fatal("the other volume's mount was aborted")
	}
}

// A client dies. Its mount is gone, and at its path is another one: the slot
// still names the dead client, and that is no proof that the mount there is its.
// Neither is that it is the only one there.
func TestSharedfsLeavesANewerMountAlone(t *testing.T) {
	client := fakeClients(t)
	for _, c := range []struct {
		name        string
		noted, gone bool
	}{
		{"its process stays", true, false},
		{"its process stays, and nobody saw its mount", false, false},
		{"its process is gone", true, true},
		{"its process is gone, and nobody saw its mount", false, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			vol := "vol_" + strings.ReplaceAll(c.name, " ", "_")
			root := sharedfsSlotRoot(vol, sharedfsSlotA)
			silentMount(t, root)
			dead := client(vol)
			if !c.noted {
				started(vol, dead.Process.Pid)
			}
			killed(t, vol, dead)
			if c.gone {
				dead.Process.Wait()
			}
			if err := unix.Unmount(root, unix.MNT_DETACH); err != nil {
				t.Fatal(err)
			}
			silentMount(t, root)
			if !waits(root) {
				t.Fatal("the silent mount answers")
			}
			if err := sharedfsTakeDown(vol, sharedfsSlotA, 100*time.Millisecond); err == nil || errors.Is(err, errSharedfsGoing) == c.gone {
				t.Errorf("take down: %v", err)
			}
			if sharedfsMountAt(root).id == "" || !waits(root) {
				t.Error("ended a mount that the dead client did not serve")
			}
			if !c.gone { // and it stays so: somebody has to look
				isReportedHung(t, vol)
			}
		})
	}
}

// The number of a client that is gone belongs to another volume's client now.
// The stop of the first volume does not end that one.
func TestSharedfsStopSparesAReusedPid(t *testing.T) {
	for _, noted := range []bool{false, true} {
		t.Run(fmt.Sprint("noted ", noted), func(t *testing.T) {
			client := fakeClients(t)
			for _, vol := range []string{"vol_gone", "vol_other"} {
				os.MkdirAll(sharedfsSlotRoot(vol, sharedfsSlotA), 0o755)
			}
			other := client("vol_other").Process.Pid
			started("vol_gone", other)
			if file := sharedfsServedFile("vol_gone", sharedfsSlotA); noted {
				os.WriteFile(file, []byte(fmt.Sprintf("pid %d started 1 mount 7\n", other)), 0o600)
			} else {
				os.Remove(file) // an older agent started it
			}
			runs := func() bool {
				return sharedfsDying("vol_other", sharedfsSlotA) == 0 && sharedfsSlotAlive("vol_other", sharedfsSlotA) == other
			}
			if !runs() {
				t.Fatal("the other volume's client does not run")
			}
			sharedfsStop("vol_gone")
			if !runs() {
				t.Error("the stop ended another volume's client")
			}
			sharedfsStop("vol_other")
			if sharedfsSlotAlive("vol_other", sharedfsSlotA) != 0 {
				t.Error("its own stop does not end it")
			}
		})
	}
}

// A client is killed just after its start: it has mounted, waits in its own
// mount, and has answered nobody yet. Who waits for it to serve has noted the
// mount, so it is ended, but not while another one lies over it.
func TestSharedfsClientKilledBeforeItServes(t *testing.T) {
	const vol = "vol_young"
	sharedfsLoopRig(t, false, "asks")
	sharedfsMu.Lock()
	err := sharedfsStartSlot(vol, sharedfsSlotA)
	sharedfsMu.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	root, pid := sharedfsSlotRoot(vol, sharedfsSlotA), sharedfsSlotPid(vol, sharedfsSlotA)
	asked := silentMount(t, root)
	soon := func(what string, ok func() bool) {
		t.Helper()
		for i := 0; !ok(); i++ {
			if i > 1000 {
				t.Fatal("not yet: ", what)
			}
			time.Sleep(5 * time.Millisecond)
		}
	}
	soon("the client waits in its mount", func() bool { return asked.Load() > 0 })
	waited := make(chan error, 1)
	go func() { waited <- sharedfsWaitServing(vol, sharedfsSlotA) }()
	soon("its mount is noted", func() bool { _, _, m := sharedfsServed(vol, sharedfsSlotA); return m != "" })
	syscall.Kill(pid, syscall.SIGKILL)
	soon("it dies and stays", func() bool { return sharedfsDying(vol, sharedfsSlotA) == pid })
	silentMount(t, root)
	if err := sharedfsTakeDown(vol, sharedfsSlotA, 100*time.Millisecond); !errors.Is(err, errSharedfsGoing) || !waits(root) {
		t.Fatalf("took down what lies over it: %v", err)
	}
	if err := unix.Unmount(root, unix.MNT_DETACH); err != nil {
		t.Fatal(err)
	}
	if err := sharedfsTakeDown(vol, sharedfsSlotA, sharedfsGoneWait); err != nil {
		t.Fatal(err)
	}
	if sharedfsMountAt(root).id != "" {
		t.Error("its mount is still there")
	}
	if err := <-waited; err == nil {
		t.Error("a client that was killed serves")
	}
}

// A volume is given back just after it was taken, again and again: the stop
// hits the client as it mounts. Each time its process goes.
func TestSharedfsStoppedJustAfterItsStart(t *testing.T) {
	const vol = "vol_brief"
	orig := sharedfsTestRig(t, vol)
	os.MkdirAll(filepath.Dir(sharedfsBin), 0o755)
	if err := os.WriteFile(sharedfsBin, orig, 0o755); err != nil {
		t.Fatal(err)
	}
	conns, stay := map[int]string{}, 0
	for range 60 {
		if err := sharedfsReady(t.Context(), vol); err != nil {
			t.Fatal(err)
		}
		conns[sharedfsAlive(vol)] = sharedfsMountAt(sharedfsRoot(vol)).conn
		sharedfsStop(vol)
	}
	time.Sleep(time.Second)
	for pid, conn := range conns {
		if pid > 0 && syscall.Kill(pid, 0) == nil {
			stay++
			os.WriteFile("/sys/fs/fuse/connections/"+conn+"/abort", []byte("1"), 0) // its number is no other's yet
		}
	}
	if stay > 0 {
		t.Errorf("%d of %d clients never went", stay, len(conns))
	}
}

// The clients of several volumes die and their processes stay. One look waits
// for all of them together, and keeps nobody from another volume meanwhile.
func TestSharedfsDeadClientsDoNotHoldUpOthers(t *testing.T) {
	sharedfsLoopRig(t, false, "sleep")
	atts := []volShareAtt{}
	for i := range 4 {
		vol := fmt.Sprint("vol_stays", i)
		silentMount(t, sharedfsSlotRoot(vol, sharedfsSlotA))
		killed(t, vol, fakeClient(t, vol))
		atts = append(atts, volShareAtt{AttachmentID: fmt.Sprint("vm_", i), VolumeID: vol, MountPath: fmt.Sprint("/", vol), Kind: sharedfsKind})
	}
	if err := os.MkdirAll(jailDirFor("sbx_STAYS"), 0o700); err != nil {
		t.Fatal(err)
	}
	volShareSet("sbx_STAYS", atts)
	t0, done := time.Now(), make(chan time.Duration)
	go func() { sharedfsReconcile(); done <- time.Since(t0) }()
	var held time.Duration
	for {
		select {
		case d := <-done:
			if d > sharedfsGoneWait+3*time.Second {
				t.Errorf("the look took %v", d)
			}
			if held > time.Second {
				t.Errorf("a start of another volume waited %v", held)
			}
			t.Logf("the look took %v, another volume waited %v at most", d.Round(time.Millisecond), held.Round(time.Millisecond))
			return
		case <-time.After(20 * time.Millisecond):
			t1 := time.Now()
			sharedfsMu.Lock()
			held = max(held, time.Since(t1))
			sharedfsMu.Unlock()
		}
	}
}

// syncs: one of the process's threads is in an fsync.
func syncs(pid int) bool {
	calls, _ := filepath.Glob(fmt.Sprintf("/proc/%d/task/*/syscall", pid))
	for _, call := range calls {
		if b, _ := os.ReadFile(call); strings.HasPrefix(string(b), fmt.Sprint(unix.SYS_FSYNC, " ")) {
			return true
		}
	}
	return false
}

// A real client, killed again and again while programs lock and unlock, as one
// of its threads syncs its own mount: some of the kills leave that thread
// waiting for an answer of its own process. The volume serves again within
// one look each time, what was synced is there, and nobody is left waiting.
func TestSharedfsClientKilledInItsOwnSync(t *testing.T) {
	const vol = "vol_ownsync"
	orig := sharedfsTestRig(t, vol)
	os.MkdirAll(filepath.Dir(sharedfsBin), 0o755)
	if err := os.WriteFile(sharedfsBin, orig, 0o755); err != nil {
		t.Fatal(err)
	}
	self, _ := os.Executable()
	root := sharedfsRoot(vol)
	hit := 0
	for try := 0; try < 40 && hit < 3; try++ {
		if err := sharedfsReady(t.Context(), vol); err != nil {
			t.Fatalf("try %d: %v", try, err)
		}
		if err := sharedfsWaitServing(vol, sharedfsSlotA); err != nil {
			t.Fatalf("try %d: %v", try, err)
		}
		kept := filepath.Join(root, fmt.Sprint("kept", try))
		f, err := os.Create(kept)
		if err != nil {
			t.Fatal(err)
		}
		f.WriteString("synced")
		if err := f.Sync(); err != nil {
			t.Fatal(err)
		}
		f.Close()
		abortAtCleanup(t, root)
		var load []*exec.Cmd
		for range 6 {
			c := exec.Command(self)
			c.Env = append(os.Environ(), "PT_TEST_LOCK_LOAD="+filepath.Join(root, fmt.Sprint("locked", try)))
			if err := c.Start(); err != nil {
				t.Fatal(err)
			}
			load = append(load, c)
		}
		time.Sleep(200 * time.Millisecond)
		pid := sharedfsAlive(vol)
		for end := time.Now().Add(2 * time.Second); !syncs(pid) && time.Now().Before(end); {
		}
		syscall.Kill(pid, syscall.SIGKILL)
		time.Sleep(300 * time.Millisecond)
		hung := sharedfsDying(vol, sharedfsSlotA) == pid
		if hung {
			hit++
		}
		t0 := time.Now()
		if err := sharedfsStart(vol, false); err != nil { // the supervisor's look
			t.Fatalf("try %d: %v", try, err)
		}
		if err := sharedfsWaitServing(vol, sharedfsSlotA); err != nil {
			t.Fatalf("try %d: the volume does not serve again: %v", try, err)
		}
		t.Logf("try %d: hung %v, serves again after %v", try, hung, time.Since(t0).Round(time.Millisecond))
		if b, err := os.ReadFile(kept); err != nil || string(b) != "synced" {
			t.Fatalf("try %d: the synced file reads %q, %v", try, b, err)
		}
		for _, c := range load {
			done := make(chan struct{})
			go func() { c.Wait(); close(done) }()
			select {
			case <-done:
			case <-time.After(10 * time.Second):
				t.Fatalf("try %d: a program still waits in the dead mount", try)
			}
		}
		sharedfsReattaching.Wait()
	}
	if hit == 0 {
		t.Fatal("no kill hit a client that syncs its own mount: the test shows nothing")
	}
}

// A client is replaced while somebody still writes down the mount of the one
// before. What is written down in the end is the new one's.
func TestSharedfsNotesTheClientThatRunsNow(t *testing.T) {
	const vol = "vol_noted"
	client := fakeClients(t)
	silentMount(t, sharedfsSlotRoot(vol, sharedfsSlotA))
	pids := [2]int{client(vol).Process.Pid, client(vol).Process.Pid}
	var stop atomic.Bool
	var others sync.WaitGroup
	for range 2 {
		others.Go(func() {
			for !stop.Load() {
				sharedfsNoteServed(vol, sharedfsSlotA)
			}
		})
	}
	defer others.Wait()
	defer stop.Store(true)
	wrong := 0
	for i := range 1000 {
		pid := strconv.Itoa(pids[i%2])
		if err := writeFileAtomic(sharedfsSlotPidFile(vol, sharedfsSlotA), []byte(pid), 0o600); err != nil {
			t.Fatal(err)
		}
		sharedfsNoteServed(vol, sharedfsSlotA)
		if was, _, _ := sharedfsServed(vol, sharedfsSlotA); was != pid {
			wrong++
		}
	}
	if wrong > 0 {
		t.Errorf("%d times of 1000 it was another client than the one that runs", wrong)
	}
}

// The client of a volume that nobody wants any more was told to end, and its
// process stays for a while after its mount is gone. The stop is not done until
// that is gone too, and then nothing is left of it.
func TestSharedfsStopOfAClientThatStaysIsFinishedLater(t *testing.T) {
	const vol = "vol_stays"
	client := fakeClients(t)
	os.MkdirAll(sharedfsSlotRoot(vol, sharedfsSlotA), 0o755)
	c := client(vol)
	killed(t, vol, c)
	if got := sharedfsRunning(); !slices.Contains(got, vol) {
		t.Errorf("there is nothing left to do for the volumes %q, and the client is still dying", got)
	}
	c.Process.Wait()
	sharedfsStop(vol)
	if got := sharedfsRunning(); slices.Contains(got, vol) {
		t.Errorf("still to be stopped: %q", got)
	}
	if b, err := os.ReadFile(sharedfsSlotPidFile(vol, sharedfsSlotA)); err == nil {
		t.Errorf("the process %q is still written down", b)
	}
}
