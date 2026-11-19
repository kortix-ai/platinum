package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
	"golang.org/x/sys/unix"
)

// replicaFS is a volGuestFS on a node replica's owner id over a temp root,
// with the paths its verbs report changed collected.
func replicaFS(t *testing.T) (volGuestFS, string, func() []string) {
	t.Helper()
	root := t.TempDir()
	dataRoot = t.TempDir()
	var mu sync.Mutex
	var changed []string
	prev := volLocalChanged
	volLocalChanged = func(r string, rels []string) {
		if r != root {
			t.Errorf("changed reported for root %q, want %q", r, root)
		}
		mu.Lock()
		changed = append(changed, rels...)
		mu.Unlock()
	}
	t.Cleanup(func() { volLocalChanged = prev })
	got := func() []string {
		mu.Lock()
		defer mu.Unlock()
		out := append([]string(nil), changed...)
		changed = nil
		sort.Strings(out)
		return out
	}
	return volGuestFS{sandboxID: vold.ReplicaOwner("vnr_TEST"), root: root}, root, got
}

func bodyOf(b []byte) func(io.Writer) error {
	return func(w io.Writer) error { _, err := w.Write(b); return err }
}

// The native verbs do what the guest agent's do, under the replica root.
func TestReplicaLocalVerbs(t *testing.T) {
	g, root, changed := replicaFS(t)
	ctx := context.Background()

	r, err := g.call(ctx, volGuestFileReq{Op: "replace_file", Path: g.abs("a/b/f.txt"), Size: 5, Mode: 0o640}, bodyOf([]byte("hello")), 5*time.Second)
	if err != nil || !r.OK {
		t.Fatalf("replace_file: %+v %v", r, err)
	}
	if b, _ := os.ReadFile(filepath.Join(root, "a/b/f.txt")); string(b) != "hello" {
		t.Fatalf("content %q", b)
	}
	if st, _ := os.Stat(filepath.Join(root, "a/b/f.txt")); st.Mode().Perm() != 0o640 {
		t.Fatalf("mode %v", st.Mode())
	}
	if c := changed(); len(c) != 1 || c[0] != "a/b/f.txt" {
		t.Fatalf("changed %q", c)
	}
	// No temp file is left beside it.
	ents, _ := os.ReadDir(filepath.Join(root, "a/b"))
	if len(ents) != 1 {
		t.Fatalf("left %d entries in a/b", len(ents))
	}

	st, err := g.stat(ctx, "a/b/f.txt")
	if err != nil || !st.exists || st.size != 5 || st.isDir {
		t.Fatalf("stat: %+v %v", st, err)
	}
	if st, err := g.stat(ctx, "nope"); err != nil || st.exists {
		t.Fatalf("stat of a missing path: %+v %v", st, err)
	}

	if err := g.mkdir(ctx, "d/e", &volimg.Entry{Mode: 0o755}); err != nil {
		t.Fatal(err)
	}
	if st, err := os.Stat(filepath.Join(root, "d/e")); err != nil || !st.IsDir() {
		t.Fatalf("mkdir: %v", err)
	}
	if err := g.remove(ctx, "d/e", true); err != nil {
		t.Fatal(err)
	}
	if err := g.remove(ctx, "a/b/f.txt", false); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(filepath.Join(root, "a/b/f.txt")); !os.IsNotExist(err) {
		t.Fatalf("delete left it: %v", err)
	}

	// stage_files: two copies, the second sparse; one bad path refuses the call.
	items := []volStageItem{
		{path: "s/x", e: &volimg.Entry{Size: 3, Mode: 0o600, MtimeNs: 1_700_000_000_123_456_789, Extents: []volimg.Extent{{Len: 3}}}},
		{path: "s/y", e: &volimg.Entry{Size: 8192, Mode: 0o644}},
	}
	if err := os.MkdirAll(filepath.Join(root, "s"), 0o755); err != nil {
		t.Fatal(err)
	}
	abs := []string{g.abs("s/.pt-repl.sync1.tmp"), g.abs("s/.pt-repl.sync2.tmp")}
	data := map[*volimg.Entry][]byte{items[0].e: []byte("xyz"), items[1].e: make([]byte, 8192)}
	res, err := g.stageFiles(ctx, abs, items, func(e *volimg.Entry, w io.Writer) error { _, err := w.Write(data[e]); return err })
	if err != nil || len(res) != 2 || res[0] != "" || res[1] != "" {
		t.Fatalf("stage_files: %q %v", res, err)
	}
	var sx unix.Stat_t
	if err := unix.Lstat(abs[0], &sx); err != nil || sx.Mode&0o777 != 0o600 || sx.Mtim.Nano() != 1_700_000_000_123_456_789 {
		t.Fatalf("staged x: mode %o mtime %d err %v", sx.Mode&0o777, sx.Mtim.Nano(), err)
	}
	var sy unix.Stat_t
	if err := unix.Lstat(abs[1], &sy); err != nil || sy.Size != 8192 || sy.Blocks != 0 {
		t.Fatalf("staged y: size %d blocks %d err %v", sy.Size, sy.Blocks, err)
	}
	if _, err := g.stageFiles(ctx, []string{g.abs("s/not-a-temp")}, items[:1], func(e *volimg.Entry, w io.Writer) error { _, err := w.Write(data[e]); return err }); err == nil {
		t.Fatal("stage_files took a path that is no temp name")
	}
}

// A tenant's symlink never takes a native verb out of the replica.
func TestReplicaLocalVerbsRefuseSymlinkEscape(t *testing.T) {
	g, root, _ := replicaFS(t)
	ctx := context.Background()
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "secret"), []byte("host"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(root, "evil")); err != nil {
		t.Fatal(err)
	}
	for _, op := range []string{"write_file", "replace_file"} {
		r, err := g.call(ctx, volGuestFileReq{Op: op, Path: g.abs("evil/secret"), Size: 4}, bodyOf([]byte("pwnd")), 5*time.Second)
		if err == nil && r.OK {
			t.Fatalf("%s through a symlinked folder went through", op)
		}
	}
	r, _ := g.call(ctx, volGuestFileReq{Op: "delete_path", Path: g.abs("evil/secret")}, nil, 5*time.Second)
	if r.OK {
		t.Fatal("delete_path through a symlinked folder went through")
	}
	r, _ = g.call(ctx, volGuestFileReq{Op: "mkdir", Path: g.abs("evil/sub")}, nil, 5*time.Second)
	if r.OK {
		t.Fatal("mkdir through a symlinked folder went through")
	}
	if st, err := g.stat(ctx, "evil/secret"); err == nil && st.exists {
		t.Fatal("stat followed a link out of the root")
	}
	r, _ = g.call(ctx, volGuestFileReq{Op: "write_file", Path: filepath.Join(outside, "secret"), Size: 4}, bodyOf([]byte("pwnd")), 5*time.Second)
	if r.OK {
		t.Fatal("write_file outside the root went through")
	}
	if b, _ := os.ReadFile(filepath.Join(outside, "secret")); string(b) != "host" {
		t.Fatalf("the host file changed: %q", b)
	}
	if _, err := os.Stat(filepath.Join(outside, "sub")); err == nil {
		t.Fatal("a folder was made outside the root")
	}
}

// jailOK skips a test that needs the jail (root, mount namespaces).
func jailOK(t *testing.T) {
	t.Helper()
	if os.Geteuid() != 0 {
		t.Skip("the replica jail needs root")
	}
	if os.Getenv("PT_SKIP_JAIL") != "" {
		t.Skip("PT_SKIP_JAIL")
	}
}

// The sync's own scripts run in the jail against the replica: the batched
// stat, the guarded batch and the chunk rename, with /dev/null working.
func TestReplicaJailRunsSyncScripts(t *testing.T) {
	jailOK(t)
	g, root, changed := replicaFS(t)
	ctx := context.Background()
	if err := os.WriteFile(filepath.Join(root, "old"), []byte("v1"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "gone"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("old", filepath.Join(root, "ln")); err != nil {
		t.Fatal(err)
	}
	locals, err := g.statAll(ctx, []string{"old", "gone", "ln", "missing"})
	if err != nil {
		t.Fatal(err)
	}
	if !locals["old"].exists || locals["old"].size != 2 || locals["old"].raw == "" || locals["missing"].exists ||
		!locals["ln"].isLink || locals["ln"].target != "old" {
		t.Fatalf("statAll: %+v", locals)
	}
	if c := changed(); len(c) != 0 {
		t.Fatalf("a stat reported changes: %q", c)
	}
	if err := os.WriteFile(filepath.Join(root, ".pt-repl.sync9.tmp"), []byte("v2!"), 0o644); err != nil {
		t.Fatal(err)
	}
	res, err := g.guarded(ctx, []volGuardOp{
		{path: "old", tmp: ".pt-repl.sync9.tmp", expect: locals["old"].guard()},
		{del: true, path: "gone", expect: locals["gone"].guard()},
		{del: true, path: "ln", expect: "stale"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if !res[0].done || !res[1].done || res[2].done {
		t.Fatalf("guarded: %+v", res)
	}
	if b, _ := os.ReadFile(filepath.Join(root, "old")); string(b) != "v2!" {
		t.Fatalf("old is %q", b)
	}
	if _, err := os.Lstat(filepath.Join(root, "gone")); !os.IsNotExist(err) {
		t.Fatal("gone is still there")
	}
	if c := changed(); strings.Join(c, ",") != "gone,ln,old" {
		t.Fatalf("changed %q", c)
	}
	// A failing command's exit code comes back, not an error.
	r, err := g.call(ctx, volGuestFileReq{Op: "exec", Cmd: []string{"sh", "-c", "echo out; echo err >&2 2>/dev/null; exit 3"}}, nil, 10*time.Second)
	if err != nil || !r.OK || r.ExitCode != 3 || r.Stdout != "out\n" {
		t.Fatalf("exec: %+v %v", r, err)
	}
	r, err = g.call(ctx, volGuestFileReq{Op: "exec", Cmd: []string{"no-such-binary-pt"}}, nil, 10*time.Second)
	if err != nil || r.OK || r.ExitCode != 127 {
		t.Fatalf("exec of a missing binary: %+v %v", r, err)
	}
}

// Inside the jail nothing of the host but the read-only system files and the
// replica itself can be reached, and a tenant's symlink does not change that.
func TestReplicaJailConfinesSymlinks(t *testing.T) {
	jailOK(t)
	g, root, _ := replicaFS(t)
	ctx := context.Background()
	outside := t.TempDir()
	secret := filepath.Join(outside, "secret")
	if err := os.WriteFile(secret, []byte("host"), 0o600); err != nil {
		t.Fatal(err)
	}
	for name, target := range map[string]string{"evil": outside, "sys": "/usr", "null": "/dev/null", "abs": secret} {
		if err := os.Symlink(target, filepath.Join(root, name)); err != nil {
			t.Fatal(err)
		}
	}
	try := func(script string) volGuestFileResp {
		r, err := g.call(ctx, volGuestFileReq{Op: "exec", Cmd: []string{"sh", "-c", script, "sh", root}}, nil, 10*time.Second)
		if err != nil {
			t.Fatalf("%s: %v", script, err)
		}
		return r
	}
	try(`echo pwnd > "$1/evil/secret"; echo pwnd > "$1/abs"; mkdir "$1/evil/x"; chmod 777 "$1/null"; touch "$1/sys/pt-touched"; exit 0`)
	if b, _ := os.ReadFile(secret); string(b) != "host" {
		t.Fatalf("the host file changed through a symlink: %q", b)
	}
	if _, err := os.Stat(filepath.Join(outside, "x")); err == nil {
		t.Fatal("a folder was made on the host through a symlink")
	}
	if _, err := os.Stat("/usr/pt-touched"); err == nil {
		_ = os.Remove("/usr/pt-touched")
		t.Fatal("the jail wrote into the host's /usr")
	}
	var st unix.Stat_t
	if err := unix.Stat("/dev/null", &st); err != nil || st.Mode&0o777 != 0o666 {
		t.Fatalf("host /dev/null mode %o (%v)", st.Mode&0o777, err)
	}
	// The host's data directories are not in the jail at all.
	if r := try(`test -e "` + outside + `" && echo seen; test -e "` + dataRoot + `" && echo seen; exit 0`); strings.Contains(r.Stdout, "seen") {
		t.Fatalf("host paths are visible in the jail: %q", r.Stdout)
	}
	// The replica is writable there.
	if r := try(`echo ok > "$1/inside" && cat "$1/inside"`); r.ExitCode != 0 || r.Stdout != "ok\n" {
		t.Fatalf("writing the replica in the jail: %+v", r)
	}
}

// A close waits for the replica's applies and cancels them; none starts
// while it runs.
func TestReplicaGateDrain(t *testing.T) {
	g := volReplicaGateOf("vnr_GATE")
	ctx, release, ok := g.enter(context.Background())
	if !ok {
		t.Fatal("enter refused")
	}
	done := make(chan struct{})
	go func() {
		<-ctx.Done()
		time.Sleep(20 * time.Millisecond)
		// done first: drain may return the instant release runs.
		close(done)
		release()
	}()
	t0 := time.Now()
	reopen := g.drain(5 * time.Second)
	select {
	case <-done:
	default:
		t.Fatal("drain returned before the apply ended")
	}
	if time.Since(t0) > 2*time.Second {
		t.Fatal("drain waited for its timeout")
	}
	if _, _, ok := g.enter(context.Background()); ok {
		t.Fatal("an apply started during the close")
	}
	reopen()
	_, rel, ok := g.enter(context.Background())
	if !ok {
		t.Fatal("applies stay refused after the close")
	}
	rel()
}

func TestParseApplyTarget(t *testing.T) {
	p, err := volParseApplyTarget("volume.logapply", json.RawMessage(`{"replicaId":"vnr_01ABC","mountId":"vnr_01ABC","epoch":3,"from":9,"cursor":7}`))
	if err != nil || !p.replica() || p.SandboxID != vold.ReplicaOwner("vnr_01ABC") || p.Epoch != 3 || p.From != 9 || p.Cursor != 7 {
		t.Fatalf("replica payload: %+v %v", p, err)
	}
	// A follow-up this host sends itself names the owner as the sandbox.
	p, err = volParseApplyTarget("volume.sync", json.RawMessage(`{"sandboxId":"replica:vnr_01ABC","mountId":"vnr_01ABC"}`))
	if err != nil || p.ReplicaID != "vnr_01ABC" || p.Epoch != 0 {
		t.Fatalf("owner payload: %+v %v", p, err)
	}
	p, err = volParseApplyTarget("volume.sync", json.RawMessage(`{"sandboxId":"sbx_1","mountId":"vm_1"}`))
	if err != nil || p.replica() || p.SandboxID != "sbx_1" {
		t.Fatalf("mount payload: %+v %v", p, err)
	}
	for _, bad := range []string{`{"replicaId":"vnr_1","mountId":"vm_other"}`, `{"replicaId":"x/../y"}`, `{"sandboxId":"a b","mountId":"m"}`, `{"sandboxId":"s"}`, `nope`} {
		if _, err := volParseApplyTarget("volume.sync", json.RawMessage(bad)); err == nil {
			t.Fatalf("took %s", bad)
		}
	}
}

// The kept cursor never passes a deferred entry, survives a restart (a new
// load), and goes with the mount.
func TestLogCursorDurable(t *testing.T) {
	dataRoot = t.TempDir()
	id := "vnr_CURSOR"
	volLogMu.Lock()
	volLogCursors[id] = 50
	volLogPending[id] = []*volLogEff{{first: 41, last: 44}, {first: 47, last: 47}}
	volLogMu.Unlock()
	if got := volLogCursorSave(id); got != 40 {
		t.Fatalf("saved %d, want 40 (below the first deferred entry)", got)
	}
	// A restart: memory gone, the file read back.
	volLogMu.Lock()
	delete(volLogCursors, id)
	delete(volLogPending, id)
	delete(volLogCursorSaved, id)
	volLogMu.Unlock()
	volLogCursorLoaded.Delete(id)
	volLogCursorLoad(id)
	volLogMu.Lock()
	got := volLogCursors[id]
	volLogMu.Unlock()
	if got != 40 {
		t.Fatalf("loaded %d, want 40", got)
	}
	volLogCursorDrop(id)
	if _, err := os.Stat(volLogCursorPath(id)); !os.IsNotExist(err) {
		t.Fatalf("cursor file kept after the mount ended: %v", err)
	}
	volLogCursorLoaded.Delete(id)
	volLogCursorLoad(id)
	volLogMu.Lock()
	_, ok := volLogCursors[id]
	volLogMu.Unlock()
	if ok {
		t.Fatal("a dropped cursor came back")
	}
}

// A jailed command is PID 1 of its own PID namespace, has no network, cannot
// mount or set the hostname (no CAP_SYS_ADMIN), and still writes and chowns
// the replica's files as the sync needs.
func TestReplicaJailDropsPrivileges(t *testing.T) {
	jailOK(t)
	g, root, _ := replicaFS(t)
	ctx := context.Background()
	in := func(script string) volGuestFileResp {
		t.Helper()
		r, err := g.call(ctx, volGuestFileReq{Op: "exec", Cmd: []string{"sh", "-c", script}}, nil, 10*time.Second)
		if err != nil || !r.OK {
			t.Fatalf("exec %q: %+v %v", script, r, err)
		}
		return r
	}
	if r := in("echo $$"); strings.TrimSpace(r.Stdout) != "1" {
		t.Fatalf("not PID 1 of its own namespace: %q", r.Stdout)
	}
	if r := in("hostname pt-jail-test 2>/dev/null; echo $?"); strings.TrimSpace(r.Stdout) == "0" {
		t.Fatal("sethostname succeeded: CAP_SYS_ADMIN survived")
	}
	if err := os.WriteFile(filepath.Join(root, "f"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	r := in(fmt.Sprintf("cd %q && chown 1234:1234 f && echo y > g && chown 1234 g && echo ok", root))
	if strings.TrimSpace(r.Stdout) != "ok" {
		t.Fatalf("file work in the jail: %+v", r)
	}
	if st, err := os.Stat(filepath.Join(root, "g")); err != nil || st.Sys().(*syscall.Stat_t).Uid != 1234 {
		t.Fatalf("chown in the jail: %v %+v", err, st)
	}
}

// A replica exec is not killed by an unrelated goroutine ending its OS thread
// (a ublk queue when its device stops). The jail carries Pdeathsig, which
// follows the thread that forked it: forked from a pooled thread that a
// locked goroutine later took and ended, it came back exit -1, no timeout.
func TestReplicaExecSurvivesThreadChurn(t *testing.T) {
	jailOK(t)
	_, root, _ := replicaFS(t)
	stop := make(chan struct{})
	churned := make(chan struct{})
	go func() {
		defer close(churned)
		for {
			select {
			case <-stop:
				return
			default:
			}
			var wg sync.WaitGroup
			for range 4 * runtime.GOMAXPROCS(0) {
				wg.Add(1)
				go func() {
					defer wg.Done()
					runtime.LockOSThread()
					_ = syscall.Getpid()
				}()
			}
			wg.Wait()
		}
	}()
	defer func() { close(stop); <-churned }()
	var wg sync.WaitGroup
	res := make([]volGuestFileResp, 16)
	errs := make([]error, len(res))
	for i := range res {
		wg.Add(1)
		go func() {
			defer wg.Done()
			res[i], errs[i] = volLocalExec(context.Background(), root, []string{"sh", "-c", "sleep 2; echo ok"}, 20_000)
		}()
	}
	wg.Wait()
	for i, r := range res {
		if errs[i] != nil || !r.OK || r.ExitCode != 0 || r.Stdout != "ok\n" {
			t.Errorf("exec %d: %+v %v", i, r, errs[i])
		}
	}
}
