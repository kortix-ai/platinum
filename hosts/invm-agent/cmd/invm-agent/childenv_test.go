package main

import (
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// sigIgnOf parses the SigIgn mask out of a /proc/<pid>/status dump.
func sigIgnOf(t *testing.T, status string) uint64 {
	t.Helper()
	for _, line := range strings.Split(status, "\n") {
		if rest, ok := strings.CutPrefix(strings.TrimSpace(line), "SigIgn:"); ok {
			v, err := strconv.ParseUint(strings.TrimSpace(rest), 16, 64)
			if err != nil {
				t.Fatalf("SigIgn %q: %v", rest, err)
			}
			return v
		}
	}
	t.Fatalf("no SigIgn line in %q", status)
	return 0
}

func ignored(mask uint64, s syscall.Signal) bool { return mask&(1<<(uint(s)-1)) != 0 }

// TestHelperChildSignals is not a test on its own: TestChildrenGetDefaultSignals
// runs this binary under a shell that ignores SIGHUP, SIGINT and SIGQUIT first,
// which is how `nohup invm-agent &` in pt-init starts the agent. It then prints
// the SigIgn mask of a child started by each path the agent has.
func TestHelperChildSignals(t *testing.T) {
	mode := os.Getenv("PT_TEST_CHILD_SIGNALS")
	if mode == "" {
		t.Skip("helper process only")
	}
	if mode == "agent" {
		handleJobControlSignals()
	}
	status := []string{"cat", "/proc/self/status"}
	r := doExec(status, 10000)
	if !r.OK {
		t.Fatalf("exec: %+v", r)
	}
	out := "exec=" + strconv.FormatUint(sigIgnOf(t, r.Stdout), 16) + "\n"
	resetProcRegistry(t)
	for _, pty := range []bool{false, true} {
		p := doProcStart(req{Cmd: status, PTY: pty})
		if !p.OK {
			t.Fatalf("proc_start pty=%v: %+v", pty, p)
		}
		waitForExit(t, p.Handle, 10*time.Second)
		so, _ := logsOf(t, p.Handle)
		out += "proc_pty_" + strconv.FormatBool(pty) + "=" + strconv.FormatUint(sigIgnOf(t, so), 16) + "\n"
	}
	os.Stdout.WriteString("RESULT\n" + out)
}

// Every guest process had SIGINT and SIGHUP ignored: ^C in a terminal did
// nothing and `proc_signal INT` was a silent no-op (giga check
// process.deep.ctrl_c_and_sigint_interrupt, dev 2026-10-16). The agent
// inherited them ignored from pt-init and passed that on to every child.
//
// The "inherited" run is the control: without the agent's handling, the
// harness must reproduce the bug, or the "agent" run proves nothing.
func TestChildrenGetDefaultSignals(t *testing.T) {
	sh, err := exec.LookPath("sh")
	if err != nil {
		t.Skip("no sh")
	}
	run := func(mode string) map[string]uint64 {
		t.Helper()
		c := exec.Command(sh, "-c", `trap '' HUP INT QUIT; exec "$0" -test.run='^TestHelperChildSignals$' -test.count=1`, os.Args[0])
		c.Env = append(os.Environ(), "PT_TEST_CHILD_SIGNALS="+mode)
		b, err := c.CombinedOutput()
		if err != nil {
			t.Fatalf("%s helper: %v\n%s", mode, err, b)
		}
		_, res, ok := strings.Cut(string(b), "RESULT\n")
		if !ok {
			t.Fatalf("%s helper printed no result:\n%s", mode, b)
		}
		got := map[string]uint64{}
		for _, line := range strings.Split(strings.TrimSpace(res), "\n") {
			k, v, ok := strings.Cut(strings.TrimSpace(line), "=")
			if !ok {
				break
			}
			n, err := strconv.ParseUint(v, 16, 64)
			if err != nil {
				break
			}
			got[k] = n
		}
		if len(got) != 3 {
			t.Fatalf("%s helper: want 3 results, got %v\n%s", mode, got, b)
		}
		return got
	}

	for path, mask := range run("inherited") {
		if !ignored(mask, syscall.SIGINT) || !ignored(mask, syscall.SIGHUP) {
			t.Fatalf("control: %s child has SigIgn %x — the harness no longer reproduces pt-init's start", path, mask)
		}
	}
	for path, mask := range run("agent") {
		for _, s := range []syscall.Signal{syscall.SIGHUP, syscall.SIGINT, syscall.SIGQUIT} {
			if ignored(mask, s) {
				t.Errorf("%s child starts with %v ignored (SigIgn %x)", path, s, mask)
			}
		}
	}
}

// exec and processes ran with HOME=/ while root's home is /root (giga check
// exec.deep.home_is_users_home, dev 2026-10-16).
func TestLoginEnvFromPasswd(t *testing.T) {
	u, err := user.Current()
	if err != nil || u.HomeDir == "" || u.HomeDir == "/" {
		t.Skipf("no usable passwd entry for this uid: %+v %v", u, err)
	}
	saved := bootEnvFiles
	t.Cleanup(func() { bootEnvFiles = saved })
	dir := t.TempDir()
	image, created := filepath.Join(dir, "pt-image-env"), filepath.Join(dir, "environment")
	bootEnvFiles = []string{image, created}

	t.Setenv("HOME", "/")
	t.Setenv("USER", "")
	t.Setenv("LOGNAME", "")
	fixLoginEnv()
	r := doExec([]string{"sh", "-c", `printf '%s|%s|%s' "$HOME" "$USER" "$LOGNAME"`}, 10000)
	if want := u.HomeDir + "|" + u.Username + "|" + u.Username; !r.OK || r.Stdout != want {
		t.Fatalf("child env %q (%+v), want %q", r.Stdout, r, want)
	}

	// The boot's own HOME stays: a real value, or "/" that the image or the
	// create-time env asked for.
	t.Setenv("HOME", "/srv/app")
	fixLoginEnv()
	if h := os.Getenv("HOME"); h != "/srv/app" {
		t.Fatalf("HOME=/srv/app replaced by %q", h)
	}
	for _, f := range []string{image, created} {
		if err := os.WriteFile(f, []byte("PATH=/bin\nHOME=/\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		t.Setenv("HOME", "/")
		fixLoginEnv()
		if h := os.Getenv("HOME"); h != "/" {
			t.Fatalf("%s sets HOME=/ explicitly, but the agent replaced it with %q", filepath.Base(f), h)
		}
		_ = os.Remove(f)
	}
	t.Setenv("USER", "someone")
	fixLoginEnv()
	if v := os.Getenv("USER"); v != "someone" {
		t.Fatalf("USER=someone replaced by %q", v)
	}
}
