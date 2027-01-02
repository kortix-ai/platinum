package main

import (
	"bytes"
	"encoding/binary"
	"io"
	"net"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// openPTY opens a terminal as the host does and returns the caller's end, behind the ack, and a channel that closes
// when the agent has let go of it.
func openPTY(t *testing.T, r req) (net.Conn, <-chan struct{}) {
	t.Helper()
	caller, agent := net.Pipe()
	over := make(chan struct{})
	go func() { defer close(over); defer agent.Close(); handlePTY(agent, r) }()
	t.Cleanup(func() { _ = caller.Close(); <-over })
	_ = caller.SetDeadline(time.Now().Add(20 * time.Second))
	var size [4]byte
	if _, err := io.ReadFull(caller, size[:]); err != nil {
		t.Fatal(err)
	}
	ack := make([]byte, binary.BigEndian.Uint32(size[:]))
	if _, err := io.ReadFull(caller, ack); err != nil || !bytes.Contains(ack, []byte(`"ok":true`)) {
		t.Fatalf("ack %s: %v", ack, err)
	}
	return caller, over
}

func TestPTYHasTheSizeThatWasAskedForFromItsStart(t *testing.T) {
	for _, c := range []struct {
		rows, cols int
		want       string
	}{{50, 180, "50 180"}, {0, 0, "24 80"}, {-1, 1 << 16, "24 80"}, {0, 120, "24 120"}} {
		conn, _ := openPTY(t, req{Cmd: []string{"stty", "size"}, Rows: c.rows, Cols: c.cols})
		out, err := io.ReadAll(conn)
		if got := strings.TrimSpace(string(out)); got != c.want || err != nil {
			t.Errorf("asked for %d rows, %d columns: %q, want %q (%v)", c.rows, c.cols, got, c.want, err)
		}
	}
}

func TestPTYEndsWithItsShellAndNotWithAJobInTheBackground(t *testing.T) {
	begin := time.Now()
	conn, _ := openPTY(t, req{Cmd: []string{"bash", "-c", "set -m; sleep 60 & echo $!; seq 200"}})
	out, err := io.ReadAll(conn)
	if took := time.Since(begin); err != nil || took > 4*time.Second {
		t.Fatalf("open for %s after its shell ended (%v)", took, err)
	}
	lines := strings.Fields(string(out))
	if len(lines) != 201 || lines[200] != "200" {
		t.Fatalf("what the shell wrote before it ended did not all arrive: %q", out)
	}
	job, err := strconv.Atoi(lines[0])
	if err != nil {
		t.Fatal(err)
	}
	defer syscall.Kill(job, syscall.SIGKILL)
	if err := syscall.Kill(job, 0); err != nil {
		t.Errorf("the job in the background went with the terminal: %v", err)
	}
}

func TestPTYGivesASlowCallerEverything(t *testing.T) {
	conn, _ := openPTY(t, req{Cmd: []string{"bash", "-c", "set -m; sleep 60 & echo $!; seq 20000"}})
	var out []byte
	buf := make([]byte, 4096)
	for {
		n, err := conn.Read(buf)
		out = append(out, buf[:n]...)
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		time.Sleep(5 * time.Millisecond)
	}
	lines := strings.Fields(string(out))
	if job, err := strconv.Atoi(lines[0]); err == nil {
		defer syscall.Kill(job, syscall.SIGKILL)
	}
	if len(lines) != 20001 || lines[20000] != "20000" {
		t.Errorf("%d lines, the last %q; want 20001", len(lines), lines[len(lines)-1])
	}
}

func TestPTYEndsAlsoWhenAJobInTheBackgroundWritesForEver(t *testing.T) {
	begin := time.Now()
	conn, _ := openPTY(t, req{Cmd: []string{"bash", "-c", "set -m; (for i in $(seq 1000); do echo on; sleep 0.02; done) & sleep 0.1"}})
	_, err := io.Copy(io.Discard, conn)
	if took := time.Since(begin); err != nil || took > ptyDrainMax+3*time.Second {
		t.Errorf("open for %s (%v), at most %s after its shell", took, err, ptyDrainMax)
	}
}

func TestPTYEndsItsShellWhenTheCallerGoes(t *testing.T) {
	conn, over := openPTY(t, req{Cmd: []string{"bash", "-c", "echo $$; exec sleep 60"}})
	buf := make([]byte, 32)
	n, err := conn.Read(buf)
	shell, perr := strconv.Atoi(strings.TrimSpace(string(buf[:n])))
	if err != nil || perr != nil {
		t.Fatal(err, perr)
	}
	_ = conn.Close()
	select {
	case <-over:
	case <-time.After(5 * time.Second):
		t.Fatal("the agent still holds it")
	}
	if err := syscall.Kill(shell, 0); err != syscall.ESRCH {
		t.Errorf("the shell is still there: %v", err)
	}
}
