package main

// The additive-only guarantee, checked on the wire rather than by inspection.
//
// The proc_* and agent_* verbs were bolted onto the SAME req/resp pair the old
// verbs use, so a mistake here is not a compile error — it is a field that
// quietly starts appearing in the reply to `ping`. The host agent and the CP
// parse those replies, some of them by shape, and a guest image is upgraded
// independently of the host that talks to it: a new agent WILL be answering an
// old caller in production. So the contract is byte-for-byte, and the only
// honest way to assert it is to drive handle() over a real connection and
// compare the frames.

import (
	"encoding/binary"
	"encoding/json"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// wireClient drives handle() over an in-memory connection using the agent's own
// 4-byte-length framing, and hands back the RAW reply bytes — not a decoded
// struct, which would hide exactly the difference we are looking for.
type wireClient struct {
	t    *testing.T
	conn net.Conn
	done chan struct{}
}

func newWireClient(t *testing.T) *wireClient {
	t.Helper()
	client, server := net.Pipe()
	w := &wireClient{t: t, conn: client, done: make(chan struct{})}
	go func() { handle(server); close(w.done) }()
	t.Cleanup(func() {
		_ = client.Close()
		select {
		case <-w.done:
		case <-time.After(5 * time.Second):
			t.Error("handle() did not return after the connection closed")
		}
	})
	return w
}

func (w *wireClient) call(raw string) string {
	w.t.Helper()
	_ = w.conn.SetDeadline(time.Now().Add(10 * time.Second))
	hdr := make([]byte, 4)
	binary.BigEndian.PutUint32(hdr, uint32(len(raw)))
	if _, err := w.conn.Write(append(hdr, raw...)); err != nil {
		w.t.Fatalf("write %s: %v", raw, err)
	}
	if _, err := io.ReadFull(w.conn, hdr); err != nil {
		w.t.Fatalf("read header for %s: %v", raw, err)
	}
	body := make([]byte, binary.BigEndian.Uint32(hdr))
	if _, err := io.ReadFull(w.conn, body); err != nil {
		w.t.Fatalf("read body for %s: %v", raw, err)
	}
	return string(body)
}

// A caller that has never heard of managed processes must get the same bytes it
// has always got. Every expectation below is the reply the agent produced
// BEFORE proc_* existed.
func TestOldVerbsAnswerByteIdentically(t *testing.T) {
	w := newWireClient(t)

	// ping. RuntimeReady is a tri-state pointer and stays absent when no
	// runtime endpoint answers on loopback, which is the case in a test binary.
	if got := w.call(`{"op":"ping"}`); got != `{"ok":true,"exit_code":0}` &&
		!strings.HasPrefix(got, `{"ok":true,"exit_code":0,"runtime_ready":`) {
		t.Errorf("ping reply changed shape: %s", got)
	}

	// exec, success and failure. exit_code is the one field that is NOT
	// omitempty, by design: a caller distinguishing 0 from absent would break.
	if got := w.call(`{"op":"exec","cmd":["/bin/echo","hi"]}`); got != `{"ok":true,"stdout":"hi\n","exit_code":0}` {
		t.Errorf("exec reply changed: %s", got)
	}
	if got := w.call(`{"op":"exec","cmd":["/definitely/not/a/binary"]}`); !strings.HasPrefix(got, `{"ok":false,"exit_code":127,"error":`) {
		t.Errorf("exec-failure reply changed: %s", got)
	}
	if got := w.call(`{"op":"exec"}`); got != `{"ok":false,"exit_code":0,"error":"empty cmd"}` {
		t.Errorf("empty-exec reply changed: %s", got)
	}

	// An unknown verb. This exact string is the version signal the protocol
	// leans on: a caller reads "unknown op: agent_info" as "this guest predates
	// managed processes" rather than as an error.
	if got := w.call(`{"op":"no_such_verb"}`); got != `{"ok":false,"exit_code":0,"error":"unknown op: no_such_verb"}` {
		t.Errorf("unknown-op reply changed: %s", got)
	}

	// exec's timeout reply. `timed_out` is a POINTER in the struct now, because
	// false is a meaningful answer on the proc_* verbs — but on THIS verb it
	// must still appear only when true, and exit_code must still be the
	// long-standing -1 rather than the 128+SIGKILL managed processes report.
	// Nothing else in the tree can catch that regression: it is a value and a
	// key, not a type.
	if got := w.call(`{"op":"exec","cmd":["sleep","5"],"timeout_ms":100}`); got != `{"ok":false,"exit_code":-1,"error":"timeout","timed_out":true}` {
		t.Errorf("exec timeout reply changed: %s", got)
	}
	// …and a command that did NOT time out still carries no timed_out key at
	// all (covered by the exact strings above, asserted here explicitly because
	// it is the half a pointer could silently start emitting).
	if got := w.call(`{"op":"exec","cmd":["/bin/echo","t"]}`); strings.Contains(got, "timed_out") {
		t.Errorf("exec grew a timed_out key on a command that finished: %s", got)
	}

	// A file op, to cover the second-largest reply shape.
	if got := w.call(`{"op":"stat_file","path":"/no/such/file"}`); !strings.HasPrefix(got, `{"ok":false,"exit_code":0,"error":`) {
		t.Errorf("stat_file reply changed: %s", got)
	}
	if got := w.call(`{"op":"mkdir","path":"/tmp/pt-wire-compat"}`); got != `{"ok":true,"exit_code":0}` {
		t.Errorf("mkdir reply changed: %s", got)
	}
}

// The new verbs must not merely work — they must not smuggle any of their
// fields into a reply they do not belong in, on the SAME connection.
func TestNewVerbsAddFieldsOnlyToTheirOwnReplies(t *testing.T) {
	resetProcRegistry(t)
	w := newWireClient(t)

	info := w.call(`{"op":"agent_info"}`)
	var m map[string]any
	if err := json.Unmarshal([]byte(info), &m); err != nil {
		t.Fatalf("agent_info: %v (%s)", err, info)
	}
	for _, k := range []string{"agent_version", "image_sha256", "caps", "pid"} {
		if _, ok := m[k]; !ok {
			t.Errorf("agent_info missing %q: %s", k, info)
		}
	}

	start := w.call(`{"op":"proc_start","cmd":["/bin/echo","managed"]}`)
	var sm map[string]any
	if err := json.Unmarshal([]byte(start), &sm); err != nil {
		t.Fatalf("proc_start: %v (%s)", err, start)
	}
	handle, _ := sm["handle"].(string)
	if handle == "" {
		t.Fatalf("proc_start returned no handle: %s", start)
	}
	defer w.call(`{"op":"proc_kill","handle":"` + handle + `"}`)

	// …and now an old verb again, on the same connection, after all of that.
	if got := w.call(`{"op":"ping"}`); got != `{"ok":true,"exit_code":0}` &&
		!strings.HasPrefix(got, `{"ok":true,"exit_code":0,"runtime_ready":`) {
		t.Errorf("ping polluted by the proc_* fields: %s", got)
	}
	if got := w.call(`{"op":"exec","cmd":["/bin/echo","after"]}`); got != `{"ok":true,"stdout":"after\n","exit_code":0}` {
		t.Errorf("exec polluted by the proc_* fields: %s", got)
	}
}

// The other half of the contract: a field whose FALSE value carries meaning has
// to be on the wire even when it is false.
//
// `running` was `bool` with omitempty, so "this process has exited" serialized
// as nothing at all and a client could not tell it from an agent that had never
// heard of the field — while the exit_code sitting next to it was only
// trustworthy in exactly that case. Asserted on the RAW frame, because the
// whole failure is a key that is absent from the JSON.
func TestProcRepliesAlwaysStateTheirBooleans(t *testing.T) {
	resetProcRegistry(t)
	w := newWireClient(t)

	start := w.call(`{"op":"proc_start","cmd":["sh","-c","exit 0"]}`)
	var sm map[string]any
	if err := json.Unmarshal([]byte(start), &sm); err != nil {
		t.Fatalf("proc_start: %v (%s)", err, start)
	}
	handle, _ := sm["handle"].(string)
	if handle == "" {
		t.Fatalf("proc_start returned no handle: %s", start)
	}

	// Wait for the exit, then read the two replies a caller actually acts on.
	wait := w.call(`{"op":"proc_wait","handle":"` + handle + `","timeout_ms":5000}`)
	logs := w.call(`{"op":"proc_logs","handle":"` + handle + `"}`)
	for _, tc := range []struct{ what, frame string }{{"proc_wait", wait}, {"proc_logs", logs}} {
		var m map[string]any
		if err := json.Unmarshal([]byte(tc.frame), &m); err != nil {
			t.Fatalf("%s: %v (%s)", tc.what, err, tc.frame)
		}
		for _, field := range []string{"running", "timed_out", "exit_code"} {
			v, ok := m[field]
			if !ok {
				t.Errorf("%s omitted %q — false is an ANSWER here, not a default: %s", tc.what, field, tc.frame)
				continue
			}
			if b, isBool := v.(bool); field != "exit_code" && isBool && b {
				t.Errorf("%s reported %s:true for an exited process: %s", tc.what, field, tc.frame)
			}
		}
		// The process exited cleanly, so there is no signal to report and the
		// key stays out. 0 is not a signal, so absent and 0 mean the same thing
		// — the reason this ONE field can be omitempty when the bools cannot.
		if _, ok := m["signal"]; ok {
			t.Errorf("%s reported a signal for a process that exited normally: %s", tc.what, tc.frame)
		}
	}
	var logsMap map[string]any
	if err := json.Unmarshal([]byte(logs), &logsMap); err != nil {
		t.Fatalf("proc_logs: %v (%s)", err, logs)
	}
	if logsMap["drained"] != true {
		t.Fatalf("proc_logs must explicitly report final-output drain: %s", logs)
	}

	// A signalled process reports both, and reports them in the same frame.
	sig := w.call(`{"op":"proc_start","cmd":["sleep","30"]}`)
	if err := json.Unmarshal([]byte(sig), &sm); err != nil {
		t.Fatalf("proc_start: %v (%s)", err, sig)
	}
	sh, _ := sm["handle"].(string)
	w.call(`{"op":"proc_signal","handle":"` + sh + `","signal":15}`)
	var m map[string]any
	frame := w.call(`{"op":"proc_wait","handle":"` + sh + `","timeout_ms":5000}`)
	if err := json.Unmarshal([]byte(frame), &m); err != nil {
		t.Fatalf("proc_wait: %v (%s)", err, frame)
	}
	if m["exit_code"] != float64(143) || m["signal"] != float64(15) {
		t.Fatalf("SIGTERM reported as exit_code=%v signal=%v, want 143/15: %s", m["exit_code"], m["signal"], frame)
	}
}

// A request carrying the new fields must parse the same as one without them —
// an old caller's `exec` cannot be perturbed by a field it does not send, and a
// new caller's extra fields must not change an old verb's behaviour.
func TestNewRequestFieldsDoNotDisturbOldVerbs(t *testing.T) {
	w := newWireClient(t)
	got := w.call(`{"op":"exec","cmd":["/bin/echo","x"],"cwd":"/nope","pty":true,"handle":"p_junk","signal":9,"group":false,"close_stdin":true,"stderr_offset":99}`)
	if got != `{"ok":true,"stdout":"x\n","exit_code":0}` {
		t.Errorf("exec honoured a proc_* field it must ignore: %s", got)
	}
}

// A guest reset retains the attached disks but loses the kernel mount table.
// Exercise the same framed calls a running sandbox can still receive.
func TestVolumeBootReadiness(t *testing.T) {
	dir := t.TempDir()
	write := func(name, data string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(filepath.Join(dir, name)), 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, name), []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Mkdir(filepath.Join(dir, "block"), 0755); err != nil {
		t.Fatal(err)
	}
	const root = "36 25 253:0 / / rw - ext4 /dev/vda rw\n"
	write("mountinfo", root)
	bootVolumes = &volumeBootCheck{blocks: filepath.Join(dir, "block"), mountinfo: filepath.Join(dir, "mountinfo"), settle: time.Now().Add(time.Minute)}
	t.Cleanup(func() { bootVolumes = nil })
	if !bootVolumes.pending() {
		t.Fatal("empty sysfs passed the boot check")
	}
	write("block/vda/dev", "253:0")
	if bootVolumes.pending() {
		t.Fatal("a plain root disk must not wait for a serial")
	}
	write("block/vdb/dev", "253:16")
	if !bootVolumes.pending() {
		t.Fatal("still probing vdb passed the boot check")
	}
	write("block/vdb/serial", "pvmnopqrstuvwx-1\x00\n")
	w := newWireClient(t)
	if got := w.call(`{"op":"ping"}`); !strings.Contains(got, `"runtime_ready":false`) || !strings.Contains(got, `"runtime_reason":"volume_not_mounted"`) || !strings.Contains(got, `"ok":true`) {
		t.Errorf("live guest with absent workspace: %s", got)
	}
	for _, op := range []string{"exec", "proc_start", "write_file", "pty", "stage_files"} {
		if got := newWireClient(t).call(`{"op":"` + op + `","cmd":["/bin/true"]}`); !strings.Contains(got, "volume_busy:") {
			t.Fatalf("%s accepted or wrong error: %s", op, got)
		}
	}
	if got := w.call(`{"op":"vol_mount","serial":"bad"}`); !strings.Contains(got, "bad_request") {
		t.Fatalf("mount repair blocked: %s", got)
	}
	write("mountinfo", root+"37 36 253:16 / /run/pt-vol/pvmnopqrstuvwx-1 rw - ext4 /dev/vdb rw\n")
	if !bootVolumes.pending() {
		t.Fatal("a private view alone is not a public mount")
	}
	write("mountinfo", root+"37 36 253:16 / /workspace rw - ext4 /dev/vdb rw\n")
	if got := w.call(`{"op":"exec","cmd":["/bin/true"]}`); got != `{"ok":true,"exit_code":0}` {
		t.Fatalf("mounted workspace: %s", got)
	}
}
