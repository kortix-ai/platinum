//go:build linux

package main

import (
	"bufio"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// A stand-in for Cloud Hypervisor's vsock muxer, run as a child process: it
// accepts host connections on <jail>/vsock.sock, answers "CONNECT <port>" with
// "OK <port>", and keeps every connection open, as CH does for a live stream.
// On EMFILE it retries the accept, as CH's epoll loop does (muxer.rs:448,
// "unable to accept local connection: TooManyOpenFiles").
// TestMain (main_hostpaths_test.go) hands the child here.
func fakeMuxerChild() bool {
	jail := os.Getenv("PT_TEST_FAKE_MUXER_JAIL")
	if jail == "" {
		return false
	}
	fakeMuxer(jail)
	return true
}

func fakeMuxer(jail string) {
	// Born with the descriptor budget a 1024-fd CH has left once its disks,
	// NICs and vCPUs have theirs.
	lim := unix.Rlimit{Cur: 48}
	var cur unix.Rlimit
	_ = unix.Getrlimit(unix.RLIMIT_NOFILE, &cur)
	lim.Max = cur.Max
	if err := unix.Setrlimit(unix.RLIMIT_NOFILE, &lim); err != nil {
		fmt.Fprintln(os.Stderr, "setrlimit:", err)
		os.Exit(2)
	}
	ln, err := net.Listen("unix", filepath.Join(jail, "vsock.sock"))
	if err != nil {
		fmt.Fprintln(os.Stderr, "listen:", err)
		os.Exit(2)
	}
	fmt.Println("ready")
	var held []net.Conn
	for {
		c, err := ln.Accept()
		if err != nil {
			if errors.Is(err, syscall.EMFILE) || errors.Is(err, syscall.ENFILE) {
				time.Sleep(5 * time.Millisecond)
				continue
			}
			os.Exit(3)
		}
		held = append(held, c)
		go func(c net.Conn) {
			line, err := bufio.NewReader(c).ReadString('\n')
			if err != nil {
				return
			}
			port := strings.TrimPrefix(strings.TrimSpace(line), "CONNECT ")
			_, _ = fmt.Fprintf(c, "OK %s\n", port)
		}(c)
	}
}

// The 2026-11-02 wedge, end to end on a real process: a muxer out of
// descriptors makes every host dial time out ("guest vsock ... unreachable"),
// and raising its limit from outside, as the guard does, brings the dials back
// with no restart and with every connection it already held still open.
func TestCHOutOfDescriptorsWedgesHostDialsAndTheGuardRecoversIt(t *testing.T) {
	jail := t.TempDir()
	cmd := exec.Command(os.Args[0], "-test.run=^$")
	cmd.Env = append(os.Environ(), "PT_TEST_FAKE_MUXER_JAIL="+jail)
	out, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
	if line, err := bufio.NewReader(out).ReadString('\n'); err != nil || strings.TrimSpace(line) != "ready" {
		t.Fatalf("fake muxer did not start: %q %v", line, err)
	}
	pid := cmd.Process.Pid

	// Long-lived connections fill the table, as the box's streams did.
	var open []net.Conn
	t.Cleanup(func() {
		for _, c := range open {
			c.Close()
		}
	})
	wedged := false
	for i := 0; i < 200; i++ {
		c, err := dialGuestVsock(jail, 18047, 400*time.Millisecond)
		if err != nil {
			if !strings.Contains(err.Error(), "unreachable after") {
				t.Fatalf("dial %d: unexpected error %v", i, err)
			}
			wedged = true
			break
		}
		open = append(open, c)
	}
	if !wedged {
		t.Fatal("a muxer at its descriptor limit kept accepting: the wedge did not reproduce")
	}
	held := len(open)
	if n, err := chOpenFDs(pid); err != nil || !chFDUnderPressure(n, 48) {
		t.Fatalf("a wedged muxer must read as under pressure: open=%d err=%v", n, err)
	}

	before, after, changed, err := ensureNofile(pid, chNofileWant)
	if err != nil || !changed || after.soft <= before.soft {
		t.Fatalf("ensureNofile: before=%+v after=%+v changed=%v err=%v", before, after, changed, err)
	}

	// Recovered by itself: the next dials land, the old connections survive.
	for i := 0; i < 20; i++ {
		c, err := dialGuestVsock(jail, 18047, 3*time.Second)
		if err != nil {
			t.Fatalf("dial %d after the limit was raised: %v", i, err)
		}
		open = append(open, c)
	}
	for i, c := range open[:held] {
		_ = c.SetDeadline(time.Now().Add(time.Second))
		if _, err := c.Write([]byte("x")); err != nil {
			t.Fatalf("connection %d held before the raise was lost: %v", i, err)
		}
	}
}
