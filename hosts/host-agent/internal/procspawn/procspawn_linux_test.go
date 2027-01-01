package procspawn

import (
	"context"
	"os"
	"os/exec"
	"runtime"
	"sync"
	"syscall"
	"testing"
	"time"
)

// A Pdeathsig child started here outlives the OS thread its Start ran on: the
// caller locks its thread and returns, so the runtime ends that thread.
func TestChildSurvivesCallerThreadExit(t *testing.T) {
	cmd := exec.Command("/bin/sleep", "60")
	cmd.SysProcAttr = &syscall.SysProcAttr{Pdeathsig: syscall.SIGKILL}
	// The main thread never ends (the runtime wedges it instead): park a
	// locked goroutine on it so the starter lands on a thread that does.
	hold := make(chan struct{})
	defer close(hold)
	errc := make(chan error, 1)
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
			errc <- Start(context.Background(), cmd)
		}()
		if !<-onMain {
			break
		}
	}
	if err := <-errc; err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }()
	time.Sleep(500 * time.Millisecond)
	var ws syscall.WaitStatus
	if pid, err := syscall.Wait4(cmd.Process.Pid, &ws, syscall.WNOHANG, nil); err != nil || pid != 0 {
		t.Fatalf("the child died with the thread that started it: %v %v", ws, err)
	}
}

// A start held up on one spawn thread does not hold up the others, and a
// caller whose context ends while every thread is busy gives up.
func TestStartNotSerialized(t *testing.T) {
	Start(context.Background(), exec.Command("/bin/true")) // spawn the threads
	release := make(chan struct{})
	var wg sync.WaitGroup
	blocked := func() {
		wg.Add(1)
		go func() { defer wg.Done(); Start(context.Background(), &exec.Cmd{Path: "/blocked"}) }()
	}
	startFn = func(c *exec.Cmd) error {
		if c.Path == "/blocked" {
			<-release
		}
		return nil
	}
	defer func() { close(release); wg.Wait(); startFn = (*exec.Cmd).Start }()
	for i := 0; i < spawners-1; i++ {
		blocked()
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := Start(ctx, &exec.Cmd{Path: "/free"}); err != nil {
		t.Fatalf("a start behind %d stalled ones: %v", spawners-1, err)
	}
	blocked()
	time.Sleep(100 * time.Millisecond)
	ctx2, cancel2 := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel2()
	if err := Start(ctx2, &exec.Cmd{Path: "/free"}); err != context.DeadlineExceeded {
		t.Fatalf("every thread stalled: start = %v, want the context's error", err)
	}
}
