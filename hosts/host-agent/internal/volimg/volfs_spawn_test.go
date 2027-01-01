package volimg

import (
	"context"
	"encoding/binary"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"
)

// fakeHelper writes a stand-in pt-volfs: it answers OPEN and STATFS from a
// canned reply stream, then runs tail (shell). cat does not get its stdin: a
// kill landing as cat exits would leave the pipe open behind it, and the
// host's next call would write and read the canned STATFS from a dead helper. No environment reaches a
// helper, so everything it needs is in the script.
func fakeHelper(t *testing.T, tail string) string {
	t.Helper()
	dir := t.TempDir()
	le := binary.LittleEndian
	var r []byte
	open := le.AppendUint64(nil, 1024)
	open = le.AppendUint32(open, 4096)
	open = append(open, make([]byte, 16+8+8+8+4)...)
	r = le.AppendUint32(r, uint32(4+len(open)))
	r = le.AppendUint32(r, 0)
	r = append(r, open...)
	sfs := le.AppendUint64(nil, 1024)
	sfs = append(sfs, make([]byte, 8+8+8+8+4)...)
	sfs = le.AppendUint32(sfs, 4096)
	r = le.AppendUint32(r, uint32(4+len(sfs)))
	r = le.AppendUint32(r, 0)
	r = append(r, sfs...)
	replies := filepath.Join(dir, "replies")
	if err := os.WriteFile(replies, r, 0o644); err != nil {
		t.Fatal(err)
	}
	script := filepath.Join(dir, "pt-volfs")
	body := fmt.Sprintf("#!/bin/sh\n[ \"$1\" = --version ] && { echo 'pt-volfs 2 (fake)'; exit 0; }\n/bin/cat %s </dev/null\n%s\n", replies, tail)
	if err := os.WriteFile(script, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
	// Reachable by the uid the helper runs as when the test runs as root:
	// t.TempDir makes its parent 0700 too.
	_ = os.Chmod(filepath.Dir(dir), 0o755)
	_ = os.Chmod(dir, 0o755)
	return script
}

// crashAfterOpen holds a crashing fake until the host's OPEN is in its stdin:
// one that dies first fails StartVolfs itself ("volfs open: helper gone:
// ... broken pipe"), not the call the test is about.
const crashAfterOpen = "/usr/bin/head -c 1 >/dev/null\n"

type zeroIO struct{}

func (zeroIO) ReadAt(p []byte, off int64) (int, error)  { clear(p); return len(p), nil }
func (zeroIO) WriteAt(p []byte, off int64) (int, error) { return len(p), nil }

// exited waits up to d for pid to have exited (a zombie, or gone).
func exited(pid int, d time.Duration) bool {
	for end := time.Now().Add(d); time.Now().Before(end); time.Sleep(10 * time.Millisecond) {
		b, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
		if err != nil {
			return true
		}
		if i := strings.LastIndexByte(string(b), ')'); i > 0 && i+2 < len(b) && b[i+2] == 'Z' {
			return true
		}
	}
	return false
}

// startOnDyingThread starts a helper from a goroutine that locks its OS
// thread and returns without unlocking, so the runtime ends that thread: the
// way a ublk queue goroutine ends its thread when its device stops, on a
// thread that earlier forked a helper.
func startOnDyingThread(t *testing.T, helper string, img ImageIO) *Volfs {
	t.Helper()
	type res struct {
		fs  *Volfs
		err error
	}
	ch := make(chan res, 1)
	// The main thread never ends (the runtime wedges it instead): park a
	// locked goroutine on it so the starter lands on a thread that does.
	hold := make(chan struct{})
	t.Cleanup(func() { close(hold) })
	for {
		onMain := make(chan bool)
		go func() {
			runtime.LockOSThread()
			if syscall.Gettid() == os.Getpid() {
				onMain <- true
				<-hold
				return
			}
			onMain <- false
			fs, err := StartVolfs(context.Background(), VolfsOptions{Helper: helper}, img)
			ch <- res{fs, err}
		}()
		if !<-onMain {
			break
		}
	}
	r := <-ch
	if r.err != nil {
		t.Fatal(r.err)
	}
	return r.fs
}

// A helper outlives the OS thread its start ran on. Pdeathsig follows the
// forking thread, not the process, and the redfox index walks died this way
// whenever a ublk device stopped mid-walk.
func TestVolfsSurvivesSpawningThreadExit(t *testing.T) {
	fs := startOnDyingThread(t, fakeHelper(t, "exec /bin/sleep 60"), zeroIO{})
	defer fs.Kill()
	if exited(fs.cmd.Process.Pid, time.Second) {
		t.Fatal("the helper died with the thread that started it")
	}
	if _, err := fs.StatFS(); err != nil {
		t.Fatalf("statfs: %v", err)
	}
}

// The same with the real helper walking a real image.
func TestVolfsRealHelperSurvivesSpawningThreadExit(t *testing.T) {
	helper := os.Getenv("PT_VOLFS_TEST_HELPER")
	if helper == "" {
		t.Skip("PT_VOLFS_TEST_HELPER is not set")
	}
	img := filepath.Join(t.TempDir(), "img")
	if out, err := exec.Command(helper, "mkfs", "--size", "67108864", "--out", img).CombinedOutput(); err != nil {
		t.Fatalf("mkfs: %v %s", err, out)
	}
	f, err := os.Open(img)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	fs := startOnDyingThread(t, helper, fileIO{f})
	if exited(fs.cmd.Process.Pid, time.Second) {
		t.Fatal("the helper died with the thread that started it")
	}
	if _, err := FullIndex(context.Background(), fs, [16]byte{1}); err != nil {
		t.Fatalf("full index: %v", err)
	}
	if _, err := fs.StatFS(); err != nil {
		t.Fatalf("statfs: %v", err)
	}
	if err := fs.Close(); err != nil {
		t.Fatal(err)
	}
}

// A helper that dies fails its call with how it ended and what it last
// wrote to stderr, not only the pipe error.
func TestVolfsDeadHelperNamesSignalAndStderr(t *testing.T) {
	helper := fakeHelper(t, crashAfterOpen+"echo 'pt-volfs: ext2fs_dir_iterate: out of memory' >&2\nkill -SEGV $$")
	fs, err := StartVolfs(context.Background(), VolfsOptions{Helper: helper}, zeroIO{})
	if err != nil {
		t.Fatal(err)
	}
	defer fs.Kill()
	exited(fs.cmd.Process.Pid, 5*time.Second)
	_, err = fs.StatFS()
	if err == nil {
		t.Fatal("statfs on a dead helper succeeded")
	}
	for _, want := range []string{"helper gone", "segmentation fault", "ext2fs_dir_iterate: out of memory"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("error %q lacks %q", err, want)
		}
	}
}

// One the host killed (its context ended) says so.
func TestVolfsHostKillNamesContext(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	fs, err := StartVolfs(ctx, VolfsOptions{Helper: fakeHelper(t, "exec /bin/sleep 60")}, zeroIO{})
	if err != nil {
		t.Fatal(err)
	}
	defer fs.Kill()
	cancel()
	if !exited(fs.cmd.Process.Pid, 5*time.Second) {
		t.Fatal("the helper outlived its context")
	}
	_, err = fs.StatFS()
	if err == nil || !strings.Contains(err.Error(), "by the host: context canceled") {
		t.Fatalf("statfs: %v", err)
	}
}

// One killed through Kill says the host did it, not a bare "signal: killed".
func TestVolfsKillNamesHost(t *testing.T) {
	fs, err := StartVolfs(context.Background(), VolfsOptions{Helper: fakeHelper(t, "exec /bin/sleep 60")}, zeroIO{})
	if err != nil {
		t.Fatal(err)
	}
	fs.Kill()
	_, err = fs.StatFS()
	if err == nil || !strings.Contains(err.Error(), "by the host: Kill") {
		t.Fatalf("statfs: %v", err)
	}
}

// One that crashed before its context ended reads as the crash. A straggler
// keeps the image socket open, so the host has not yet seen the helper go
// when the context ends.
func TestVolfsCrashBeforeCancelIsNotHostKill(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	fs, err := StartVolfs(ctx, VolfsOptions{Helper: fakeHelper(t, crashAfterOpen+"/bin/sleep 3 </dev/null >/dev/null 2>&1 &\nkill -SEGV $$")}, zeroIO{})
	if err != nil {
		t.Fatal(err)
	}
	defer fs.Kill()
	if !exited(fs.cmd.Process.Pid, 5*time.Second) {
		t.Fatal("the helper did not crash")
	}
	cancel()
	time.Sleep(100 * time.Millisecond)
	_, err = fs.StatFS()
	if err == nil || !strings.Contains(err.Error(), "segmentation fault") || strings.Contains(err.Error(), "by the host") {
		t.Fatalf("statfs: %v", err)
	}
}
