package procspawn

import (
	"os"
	"os/exec"
	"runtime"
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
			errc <- Start(cmd)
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
