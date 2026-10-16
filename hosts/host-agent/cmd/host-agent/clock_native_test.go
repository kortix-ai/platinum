package main

import (
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"strings"
	"testing"
	"time"
)

// clockGuest answers guest RPCs on one end of a pipe the way an invm-agent does:
// length-prefixed JSON, many requests per connection.
type clockGuest struct {
	knowsClockSet bool
	lagNs         int64 // the guest's clock sets this far behind the target (one-way delay)
	ops           []map[string]any
}

func (g *clockGuest) serve(t *testing.T, c net.Conn) {
	defer c.Close()
	for {
		hdr := make([]byte, 4)
		if _, err := io.ReadFull(c, hdr); err != nil {
			return
		}
		buf := make([]byte, binary.BigEndian.Uint32(hdr))
		if _, err := io.ReadFull(c, buf); err != nil {
			return
		}
		var req map[string]any
		_ = json.Unmarshal(buf, &req)
		g.ops = append(g.ops, req)
		var reply any
		switch req["op"] {
		case "clock_set":
			if !g.knowsClockSet {
				reply = map[string]any{"ok": false, "error": "unknown op: clock_set"}
				break
			}
			target := int64(req["unix_ns"].(float64))
			before := time.Now().Add(-time.Hour).UnixNano() // a resumed guest: frozen an hour ago
			reply = map[string]any{"ok": true, "clock_before_ns": before, "clock_after_ns": target - g.lagNs, "clock_stepped": true}
		case "exec":
			now := time.Now().Unix()
			reply = map[string]any{"ok": true, "stdout": fmt.Sprintf("%d %d", now-3600, now), "exit_code": 0}
		default:
			reply = map[string]any{"ok": false, "error": "unknown op: " + fmt.Sprint(req["op"])}
		}
		b, _ := json.Marshal(reply)
		out := make([]byte, 4)
		binary.BigEndian.PutUint32(out, uint32(len(b)))
		if _, err := c.Write(append(out, b...)); err != nil {
			return
		}
	}
}

func TestClockSyncUsesTheNativeOpWhenTheGuestHasIt(t *testing.T) {
	host, guest := net.Pipe()
	g := &clockGuest{knowsClockSet: true}
	go g.serve(t, guest)
	out := syncGuestClockOn("sbx_test", host, 0)
	host.Close()
	if out.mode != "native" || !out.ok || !out.stepped {
		t.Fatalf("want a precise native step, got %+v", out)
	}
	for _, op := range g.ops {
		if op["op"] == "exec" {
			t.Fatalf("a guest with clock_set must never get the shell script: %v", g.ops)
		}
	}
	if abs := out.skewNs; abs > clockNativeTolerance || -abs > clockNativeTolerance {
		t.Fatalf("native skew %d ns outside %d", out.skewNs, clockNativeTolerance)
	}
}

func TestClockSyncCorrectsTheOneWayDelayWithASecondPass(t *testing.T) {
	host, guest := net.Pipe()
	g := &clockGuest{knowsClockSet: true, lagNs: int64(20 * time.Millisecond)} // lands 20 ms behind on the first pass
	go g.serve(t, guest)
	out := syncGuestClockOn("sbx_test", host, 0)
	host.Close()
	n := 0
	for _, op := range g.ops {
		if op["op"] == "clock_set" {
			n++
		}
	}
	if n != 2 {
		t.Fatalf("a set that lands >1 ms off must be corrected once: %d clock_set calls (%+v)", n, out)
	}
}

func TestClockSyncFallsBackToTheScriptOnAnOldGuest(t *testing.T) {
	host, guest := net.Pipe()
	g := &clockGuest{knowsClockSet: false}
	go g.serve(t, guest)
	out := syncGuestClockOn("sbx_test", host, 0)
	host.Close()
	if out.mode != "script" || !out.ok {
		t.Fatalf("an old guest must be synced by the script, got %+v", out)
	}
	var exec map[string]any
	for _, op := range g.ops {
		if op["op"] == "exec" {
			exec = op
		}
	}
	if exec == nil {
		t.Fatalf("no script exec after the unknown-op answer: %v", g.ops)
	}
	cmd := exec["cmd"].([]any)
	if cmd[0] != "sh" || cmd[1] != "-c" {
		t.Fatalf("the fallback must run `sh -c`, never a login shell: %v", cmd[:2])
	}
	if !strings.Contains(cmd[2].(string), "date -u -s @") {
		t.Fatalf("the fallback must still be the date script: %q", cmd[2])
	}
}
