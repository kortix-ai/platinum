package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// The size of a template is what its superblock says, and that is the guest's to
// write: nothing it says makes the host read or keep more than its disk.
func TestExt4Size(t *testing.T) {
	const disk = 64 << 20
	sb := func(magic uint16, lo, hi, logBlock, incompat uint32) []byte {
		b := make([]byte, 2048)
		binary.LittleEndian.PutUint16(b[1024+56:], magic)
		for at, v := range map[int]uint32{4: lo, 24: logBlock, 96: incompat, 336: hi} {
			binary.LittleEndian.PutUint32(b[1024+at:], v)
		}
		return b
	}
	for _, c := range []struct {
		name string
		head []byte
		want int64
	}{
		{"a template", sb(0xEF53, 8192, 0, 2, 0x80), 32 << 20},
		{"all of the disk", sb(0xEF53, 16384, 0, 2, 0x80), disk},
		{"the high half without 64bit is no size", sb(0xEF53, 8192, 9, 2, 0), 32 << 20},
		{"one block more than the disk", sb(0xEF53, 16385, 0, 2, 0), 0},
		{"more than 64 bits of bytes", sb(0xEF53, 0xFFFFFFFF, 0xFFFFFFFF, 6, 0x80), 0},
		{"no blocks", sb(0xEF53, 0, 0, 2, 0), 0},
		{"blocks of 4 TiB", sb(0xEF53, 1, 0, 32, 0), 0},
		{"nothing written", make([]byte, 2048), 0},
		{"too short", make([]byte, 100), 0},
	} {
		p := filepath.Join(t.TempDir(), "disk")
		if err := os.WriteFile(p, c.head, 0o600); err != nil {
			t.Fatal(err)
		}
		if len(c.head) >= 2048 {
			if err := os.Truncate(p, disk); err != nil {
				t.Fatal(err)
			}
		}
		if got, err := ext4Size(p); got != c.want || (err == nil) != (c.want > 0) {
			t.Errorf("%s: %d, %v, want %d", c.name, got, err, c.want)
		}
	}
}

func TestTakeRootfs(t *testing.T) {
	if _, err := exec.LookPath("mkfs.ext4"); err != nil {
		t.Skip("needs e2fsprogs")
	}
	mk := func(t *testing.T) (disk, dst string) {
		dir := t.TempDir()
		disk, dst = filepath.Join(dir, "build-out.raw"), filepath.Join(dir, "templates", "x", "rootfs.ext4")
		if err := newDisk(disk, 64<<20); err != nil {
			t.Fatal(err)
		}
		if out, err := exec.Command("mkfs.ext4", "-q", "-F", "-O", "^has_journal", disk, "16M").CombinedOutput(); err != nil {
			t.Fatalf("%v: %s", err, out)
		}
		return disk, dst
	}
	t.Run("whole", func(t *testing.T) {
		disk, dst := mk(t)
		if err := takeRootfs(context.Background(), disk, dst); err != nil {
			t.Fatal(err)
		}
		if st, err := os.Stat(dst); err != nil || st.Size() != 16<<20 || st.Mode().Perm() != 0o644 {
			t.Errorf("%v, %v", st, err)
		}
	})
	t.Run("broken", func(t *testing.T) {
		disk, dst := mk(t)
		f, err := os.OpenFile(disk, os.O_WRONLY, 0)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.WriteAt(bytes.Repeat([]byte{0xAA}, 256<<10), 4096); err != nil {
			t.Fatal(err)
		}
		f.Close()
		if err := takeRootfs(context.Background(), disk, dst); err == nil || !strings.HasPrefix(err.Error(), "the build left a broken template") {
			t.Errorf("err = %v", err)
		}
		if _, err := os.Stat(dst); err == nil {
			t.Error("it is a template all the same")
		}
	})
	t.Run("cancelled", func(t *testing.T) {
		disk, dst := mk(t)
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		if err := takeRootfs(ctx, disk, dst); err == nil {
			t.Error("a cancelled build left a template")
		}
		if _, err := os.Stat(dst); err == nil {
			t.Error("it is a template all the same")
		}
	})
}

// What the control plane hears of a build in a VM: the log as the guest gave it,
// whatever the pieces it came in, and while it is quiet whether it does anything.
func TestFollowBuildVM(t *testing.T) {
	type post struct {
		Chunk    string
		Progress bool
	}
	var mu sync.Mutex
	var posts []post
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var p post
		_ = json.NewDecoder(r.Body).Decode(&p)
		mu.Lock()
		posts = append(posts, p)
		mu.Unlock()
	}))
	defer cp.Close()
	oldURL, oldPoll, oldBeat := cpURL, buildLogPollInterval, buildHeartbeatInterval
	defer func() { cpURL, buildLogPollInterval, buildHeartbeatInterval = oldURL, oldPoll, oldBeat }()
	cpURL, buildLogPollInterval, buildHeartbeatInterval = cp.URL, 5*time.Millisecond, time.Hour

	l := followBuildVM("tpl_x")
	var out bytes.Buffer
	enc := json.NewEncoder(&out)
	_ = enc.Encode(buildVMSays{Log: "STEP 1/2: FROM a\nline {\"two\"}\n"})
	_ = enc.Encode(buildVMSays{Log: "Authorization: Bearer abcdefghijklmnop1234567890\n"})
	out.WriteString("\n[12 bytes of output were too fast to follow]\n" + `og":"the end of a line"}` + "\n" + `{"log":"cut` + "\n")
	for _, b := range out.Bytes() {
		l.write([]byte{b})
	}
	l.stop()
	var all string
	for _, p := range posts {
		if all += p.Chunk; !p.Progress {
			t.Errorf("%+v is no progress", p)
		}
	}
	for _, want := range []string{"STEP 1/2: FROM a\nline {\"two\"}\n", "[12 bytes of output"} {
		if !strings.Contains(all, want) || !strings.Contains(l.logs(), want) {
			t.Errorf("%q is missing in %q, or in the log %q", want, all, l.logs())
		}
	}
	if strings.Contains(all+l.logs(), "abcdefghijklmnop") {
		t.Errorf("a token went out: %q", all)
	}

	posts, buildHeartbeatInterval = nil, 40*time.Millisecond
	l = followBuildVM("tpl_x")
	waitFor := func(n int) []post {
		for end := time.Now().Add(10 * time.Second); time.Now().Before(end); time.Sleep(time.Millisecond) {
			mu.Lock()
			got := append([]post(nil), posts...)
			mu.Unlock()
			if len(got) >= n {
				return got[:n]
			}
		}
		t.Fatal("no heartbeat")
		return nil
	}
	if got := waitFor(2); !reflect.DeepEqual(got, []post{{"", true}, {"", false}}) { // its start, then nothing
		t.Errorf("a quiet build's heartbeats are %+v", got)
	}
	n := len(waitFor(2))
	l.write([]byte(`{"moves":true}` + "\n"))
	moved := false
	for _, p := range waitFor(n + 4)[n:] {
		moved = moved || p.Progress
	}
	if l.stop(); !moved {
		t.Error("a build that works is one that hangs")
	}

	l = followBuildVM("")
	l.write(bytes.Repeat([]byte("x"), buildVMMaxLine+1))
	if len(l.line) != 0 {
		t.Errorf("%d bytes of a line without an end are kept", len(l.line))
	}
	for range 100 {
		l.write([]byte(strings.Repeat("y", 1000) + "\n"))
	}
	if l.stop(); len(l.logs()) != buildVMTail {
		t.Errorf("the log is %d bytes", len(l.logs()))
	}
}

// What a build came to, from the guest's last word or from what became of its VM. The
// guest is not trusted to keep a token out of it.
func TestBuildVMOutcome(t *testing.T) {
	follow := followBuildVM("")
	follow.write([]byte("what it had said\n"))
	defer follow.stop()
	said := func(r buildVMResult) []byte { b, _ := json.Marshal(r); return b }
	const token = "password=hunter2hunter2"
	exit := func(b []byte) error { return &buildVMExit{Code: 1, Result: b} }
	for _, c := range []struct {
		name            string
		said            []byte
		err             error
		log, fails, not string
	}{
		{"it worked", said(buildVMResult{Logs: "all " + token}), nil, "all password=<REDACTED>", "", "hunter2"},
		{"a step failed", nil, exit(said(buildVMResult{Logs: "log " + token, Error: "step 3: " + token})), "log password=<REDACTED>", "step 3: password=<REDACTED>", "hunter2"},
		{"no memory", nil, exit(said(buildVMResult{Logs: "x", Error: "killed", OutOfMemory: true})), "x", buildMemoryPrefix, "killed"},
		{"no disk", nil, exit(said(buildVMResult{Logs: "No space left on device", Error: "exit 1"})), "No space", "of which it can use 64 GiB: exit 1", "\x00"},
		{"no last word", nil, exit([]byte("sh: " + token)), "what it had said", "exit code 1: sh: password=<REDACTED>", "hunter2"},
		{"its VM died", nil, errBuildVMDied, "what it had said", errBuildVMDied.Error(), "\x00"},
		{"cancelled at its end", said(buildVMResult{Logs: "all"}), errBuildCancelled, "all", errBuildCancelled.Error(), "\x00"},
	} {
		logs, err := buildVMOutcome(c.said, c.err, 64, follow)
		if (err == nil) != (c.fails == "") || !strings.Contains(logs, c.log) || !strings.Contains(fmt.Sprint(err), c.fails) || strings.Contains(fmt.Sprint(logs, err), c.not) {
			t.Errorf("%s: %q, %v", c.name, logs, err)
		}
	}
}

// On a host that builds in VMs a cancel reaches a build that still waits, and nothing the
// host says it can do needs the old way.
func TestHostThatBuildsInVMs(t *testing.T) {
	t.Setenv("PT_BUILD_VM", "1")
	t.Setenv(buildRootlessEnv, "1")
	if railpackCapability() != buildVMCapability() || ownStoreCapability() != buildVMCapability() {
		t.Errorf("railpackV %d, ownStoreV %d", railpackCapability(), ownStoreCapability())
	}
	if _, _, err := startBuilder(context.Background(), "tpl_r", "nixpacks"); err == nil {
		t.Error("a builder this agent does not know is not refused")
	}
	withAgentUID(t, 0)
	if registryLoginCapability() != buildVMCapability() {
		t.Errorf("registryLoginV %d", registryLoginCapability())
	}
	if s, df, err := startBuildStore(ownStore, ownStoreFence+"docker/Dockerfile", nil); s != nil || df != "docker/Dockerfile" || err != nil {
		t.Errorf("a store of its own: %v, %q, %v", s, df, err)
	}

	for range cap(buildGate) {
		buildGate <- struct{}{}
	}
	defer func() {
		for range cap(buildGate) {
			<-buildGate
		}
	}()
	b, done, err := startBuilder(context.Background(), "tpl_wait", "")
	if err != nil {
		t.Fatal(err)
	}
	defer done()
	time.AfterFunc(20*time.Millisecond, func() { cancelTemplateBuild("tpl_wait") })
	if _, err := buildTemplateInVM(b.ctx, buildVMRequest{TemplateID: "tpl_wait"}, "", "/nowhere"); !errors.Is(err, errBuildCancelled) {
		t.Errorf("err = %v", err)
	}
}

// The login of an image goes to the guest in the build's request, and only one that is
// for this image.
func TestLoginGoesToTheGuest(t *testing.T) {
	old := askRegistryLogin
	t.Cleanup(func() { askRegistryLogin = old })
	login, asked := registryLogin{"r.test/a", "u", "p4ss"}, 0
	askRegistryLogin = func(_ context.Context, _, command string) (registryLogin, error) {
		if asked++; command != "cmd_1" {
			t.Errorf("asked for %q", command)
		}
		return login, nil
	}
	var got buildVMRequest
	b, err := buildVMRequest{Image: "r.test/a:1", LoginOf: "cmd_1"}.forGuest(context.Background())
	if err != nil || json.Unmarshal(b, &got) != nil || got.Login == nil || *got.Login != login || asked != 1 {
		t.Errorf("%s, %v, asked %d times", b, err, asked)
	}
	if b, err := (buildVMRequest{Image: "r.test/b:1", LoginOf: "cmd_1"}).forGuest(context.Background()); err == nil || strings.Contains(string(b)+err.Error(), login.Password) {
		t.Errorf("a login for another repository: %s, %v", b, err)
	}
	if b, err := (buildVMRequest{Image: "r.test/a:1"}).forGuest(context.Background()); err != nil || strings.Contains(string(b), login.Password) || asked != 2 {
		t.Errorf("a build without a login: %s, %v", b, err)
	}
}

// The token of a repository is asked for when the guest is there, and goes to it in the
// same request. A build that is cancelled does not wait for one.
func TestRepoTokenGoesToTheGuest(t *testing.T) {
	var asked atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		asked.Add(1)
		var q struct{ CommandID string }
		_ = json.NewDecoder(r.Body).Decode(&q)
		if q.CommandID != "cmd_1" {
			w.WriteHeader(http.StatusConflict)
			_, _ = io.WriteString(w, `{"error":"the repository is not connected any more"}`)
			return
		}
		_, _ = io.WriteString(w, `{"token":"t0ken"}`)
	}))
	defer srv.Close()
	withTestEnv(t, srv.URL)
	sealed := json.RawMessage(`{"v":1}`)
	guestGets := func(ctx context.Context, r repoToken) (string, error) {
		b, err := buildVMRequest{Repo: "https://git.test/a", RepoToken: r}.forGuest(ctx)
		var got buildVMRequest
		if err == nil {
			err = json.Unmarshal(b, &got)
		}
		return got.Token, err
	}
	if got, err := guestGets(context.Background(), repoTokenOf("cmd_1", "", sealed)); got != "t0ken" || err != nil || asked.Load() != 1 {
		t.Errorf("%q, %v, asked %d times", got, err, asked.Load())
	}
	if got, err := guestGets(context.Background(), repoTokenOf("cmd_1", "given", nil)); got != "given" || err != nil || asked.Load() != 1 {
		t.Errorf("a token that came with the command: %q, %v, asked %d times", got, err, asked.Load())
	}
	if _, err := guestGets(context.Background(), repoTokenOf("cmd_2", "", sealed)); err == nil || err.Error() != "the repository is not connected any more" {
		t.Errorf("a refusal: %v", err)
	}
	gone, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := guestGets(gone, repoTokenOf("cmd_1", "", sealed)); !errors.Is(err, context.Canceled) {
		t.Errorf("a cancelled build: %v", err)
	}
}

// The guest pulls with it over https only, and it is in no argument, no environment and
// no file.
func TestGuestPullsWithTheLogin(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("needs files in memory")
	}
	old := askRegistryLogin
	t.Cleanup(func() { askRegistryLogin, inBuildVM = old, nil })
	dir := t.TempDir()
	podman := "#!/bin/sh\nenv > " + dir + "/env\necho \"$*\" > " + dir + "/args\ncat /proc/self/fd/3 > " + dir + "/auth\n[ ! -e " + dir + "/refuse ] || { echo 'unauthorized: MARKED' >&2; exit 125; }\n"
	if err := os.WriteFile(filepath.Join(dir, "podman"), []byte(podman), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+":"+os.Getenv("PATH"))
	login := registryLogin{"r.test/a", "u", "p4ss"}
	askRegistryLogin = func(context.Context, string, string) (registryLogin, error) { return login, nil }
	inBuildVM = &buildVMGuest{say: func(buildVMSays) {}, memory: dir}

	if err := pullWithLogin(context.Background(), "tpl_x", "this build", "r.test/a:1", nil, nil); err != nil {
		t.Fatal(err)
	}
	read := func(name string) string { b, _ := os.ReadFile(filepath.Join(dir, name)); return string(b) }
	if read("auth") != string(login.authFile()) {
		t.Errorf("podman got the login %q", read("auth"))
	}
	if env := read("env"); !strings.Contains(env, "HTTP_PROXY=http://127.0.0.1:0\n") || strings.Contains(env+read("args"), "p4ss") {
		t.Errorf("args %q, env:\n%s", read("args"), env)
	}
	if args := read("args"); !strings.Contains(args, "--tls-verify=true") || !strings.HasSuffix(args, " docker://r.test/a:1\n") {
		t.Errorf("args %q", args)
	}
	if err := os.WriteFile(filepath.Join(dir, "refuse"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := pullWithLogin(context.Background(), "tpl_x", "this build", "r.test/a:1", nil, nil); err == nil || err.Error() != pullRefused+"r.test/a:1" {
		t.Errorf("a login the registry refuses: %v", err)
	}
}

// The guest says all of a log and nothing else, and what it keeps from the image is
// never on a disk.
func TestBuildVMGuest(t *testing.T) {
	var said []buildVMSays
	inBuildVM = &buildVMGuest{say: func(s buildVMSays) { said = append(said, s) }, memory: t.TempDir()}
	defer func() { inBuildVM = nil }()
	long := strings.Repeat("ä€𝄞 and so on\n", 5000)
	sink := buildLogSink("tpl_x")
	sink([]byte(long))
	var all string
	for _, s := range said {
		if all += s.Log; len(s.Log) > 16<<10 {
			t.Errorf("a piece of %d bytes", len(s.Log))
		}
	}
	if all != long {
		t.Error("the log is not what was logged")
	}
	if got := bakeOutArgs("/dev/vdx"); !reflect.DeepEqual(got, []string{"--out", "/dev/vdx"}) {
		t.Errorf("the bake gets %v", got)
	}

	work := t.TempDir()
	df := filepath.Join(work, "Dockerfile")
	if err := os.WriteFile(df, []byte("FROM a\nRUN b\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	args, err := buildEnv{Vars: map[string]string{"A": "1"}, Key: strings.Repeat("a", 16)}.apply(df, work, nil)
	if err != nil || len(args) != 2 || !strings.Contains(args[1], "src="+inBuildVM.memory+"/") {
		t.Errorf("the variables' file: %v, %v", args, err)
	}
}
