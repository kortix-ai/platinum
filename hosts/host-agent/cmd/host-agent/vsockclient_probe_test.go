package main

import (
	"bufio"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// probeGuest is a fake CH vsock socket plus invm-agent for sandbox id: it
// answers CONNECT after okDelay, then each request after the delay reply
// returns for its op, with the frame reply builds.
type probeGuest struct {
	okDelay time.Duration
	reply   func(op string) (time.Duration, any)
}

func (g probeGuest) serve(t *testing.T, id string) {
	t.Helper()
	short, err := os.MkdirTemp("", "pt") // a unix socket path has to stay short
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(short) })
	jail := filepath.Join(short, "vms", id)
	if err := os.MkdirAll(jail, 0o755); err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("unix", filepath.Join(jail, "vsock.sock"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				line, _ := bufio.NewReader(io.LimitReader(c, 32)).ReadString('\n')
				if !strings.HasPrefix(line, "CONNECT ") {
					return
				}
				time.Sleep(g.okDelay)
				_, _ = c.Write([]byte("OK 1\n"))
				for {
					var req guestReq
					if readJSON(c, &req, 10*time.Second) != nil {
						return
					}
					d, resp := g.reply(req.Op)
					time.Sleep(d)
					if writeJSON(c, resp) != nil {
						return
					}
				}
			}(c)
		}
	}()
	vmsMu.Lock()
	vms[id] = &vmEntry{jailDir: jail}
	vmsMu.Unlock()
	t.Cleanup(func() { vmsMu.Lock(); delete(vms, id); vmsMu.Unlock() })
}

func probeDisk() guestResp {
	return guestResp{OK: true, Disk: &guestDiskStats{TotalBytes: 10 << 30, AvailBytes: 4 << 30, UsedPct: 60}}
}

// A healthy guest is alive, with its runtime word and its disk sample.
func TestGuestProbeHealthyGuest(t *testing.T) {
	const id = "sbx_probe_ok"
	ready := true
	probeGuest{reply: func(op string) (time.Duration, any) {
		if op == "ping" {
			return 0, guestResp{OK: true, RuntimeReady: &ready, RuntimeReason: "ok"}
		}
		return 0, probeDisk()
	}}.serve(t, id)
	alive, disk, rr, reason := guestProbe(id)
	if !alive || disk == nil || disk.UsedPct != 60 || rr == nil || !*rr || reason != "ok" {
		t.Fatalf("alive=%v disk=%+v runtimeReady=%v reason=%q", alive, disk, rr, reason)
	}
}

// A ping answer is a few hundred bytes. A guest that answers with a frame far
// past that used to have up to 16 MiB of it read into the agent, per probe and
// eight probes at a time; now the probe refuses it.
func TestGuestProbeRefusesAnOversizedReply(t *testing.T) {
	const id = "sbx_probe_big"
	probeGuest{reply: func(op string) (time.Duration, any) {
		return 0, guestResp{OK: true, Stdout: strings.Repeat("x", 2*guestProbeReplyMax)}
	}}.serve(t, id)
	if alive, _, _, _ := guestProbe(id); alive {
		t.Fatal("a ping reply past guestProbeReplyMax was accepted")
	}
}

// Every step inside its own old bound (the CONNECT answer, the ping, the disk
// sample, each well under 2 s) but the sum past the probe's budget: the probe
// returns at the budget, alive (the ping made it) with no disk sample. Each
// read used to take a fresh deadline, so the probe ran to the sum.
func TestGuestProbeKeepsToOneBudget(t *testing.T) {
	const id = "sbx_probe_slow"
	old := guestProbeBudget
	guestProbeBudget = time.Second
	t.Cleanup(func() { guestProbeBudget = old })
	probeGuest{okDelay: 300 * time.Millisecond, reply: func(op string) (time.Duration, any) {
		if op == "ping" {
			return 300 * time.Millisecond, guestResp{OK: true}
		}
		return 700 * time.Millisecond, probeDisk()
	}}.serve(t, id)
	t0 := time.Now()
	alive, disk, _, _ := guestProbe(id)
	took := time.Since(t0)
	if !alive {
		t.Fatal("the ping answered inside the budget and was not counted")
	}
	if disk != nil || took > guestProbeBudget+250*time.Millisecond {
		t.Fatalf("probe took %s (disk=%+v): it ran past its %s budget", took, disk, guestProbeBudget)
	}
}
