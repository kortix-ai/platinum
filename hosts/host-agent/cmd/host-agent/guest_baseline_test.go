package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// platinum#1444 items 13-16: what a normal Linux VM has.
func TestGuestSysctlArgsAreTheVMFloors(t *testing.T) {
	got := guestSysctlArgs(vmRateLimitsFromEnv())
	for _, want := range []string{
		" sysctl.fs.inotify.max_user_watches=524288",
		" sysctl.fs.inotify.max_user_instances=8192",
		" sysctl.vm.max_map_count=1048576",
		" sysctl.kernel.pid_max=4194304",
	} {
		if !strings.Contains(got, want) {
			t.Errorf("guestSysctlArgs(vmRateLimitsFromEnv()) = %q, missing %q", got, want)
		}
	}
	// The kernel reads one token per parameter, and the whole command line
	// (x86 COMMAND_LINE_SIZE 2048) still carries pt_ip, the panic and console
	// settings and any operator extras.
	// 512 with the writeback limits (guest_writeback.go).
	if len(got) > 512 {
		t.Errorf("guestSysctlArgs(vmRateLimitsFromEnv()) is %d bytes", len(got))
	}
	for _, tok := range strings.Fields(got) {
		if !strings.HasPrefix(tok, "sysctl.") || strings.Count(tok, "=") != 1 {
			t.Errorf("malformed token %q", tok)
		}
	}
}

func TestGuestBaselineRaisesOnlyWhatABootLacked(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	run := func(t *testing.T, cmdline, ptInit string, have map[string]string, fuseMode os.FileMode) (string, map[string]string, os.FileMode) {
		root := t.TempDir()
		write := func(p, s string, mode os.FileMode) {
			p = filepath.Join(root, p)
			if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(p, []byte(s), mode); err != nil {
				t.Fatal(err)
			}
			if err := os.Chmod(p, mode); err != nil {
				t.Fatal(err)
			}
		}
		write("proc/cmdline", cmdline+"\n", 0o644)
		write("sbin/pt-init", ptInit, 0o755)
		for k, v := range have {
			write("proc/sys/"+k, v+"\n", 0o644)
		}
		write("dev/fuse", "", fuseMode)
		cmd := exec.Command("sh", "-c", guestBaselineScript(""))
		cmd.Env = append(os.Environ(), "PT_BASELINE_ROOT="+root)
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("script: %v\n%s", err, out)
		}
		after := map[string]string{}
		for k := range have {
			b, _ := os.ReadFile(filepath.Join(root, "proc/sys", k))
			after[k] = strings.TrimSpace(string(b))
		}
		st, _ := os.Stat(filepath.Join(root, "dev/fuse"))
		return string(out), after, st.Mode().Perm()
	}
	stock := map[string]string{
		"fs/inotify/max_user_watches":   "8192",
		"fs/inotify/max_user_instances": "128",
		"vm/max_map_count":              "65530",
		"kernel/pid_max":                "4194304", // already there: left alone
	}

	t.Run("a guest booted before the floors gets them raised", func(t *testing.T) {
		out, after, fuse := run(t, "console=ttyS0 root=/dev/vda rw init=/sbin/pt-init pt_ip=10.42.1.2", "#!/bin/sh\n", stock, 0o600)
		want := map[string]string{
			"fs/inotify/max_user_watches":   "524288",
			"fs/inotify/max_user_instances": "8192",
			"vm/max_map_count":              "1048576",
			"kernel/pid_max":                "4194304",
		}
		for k, v := range want {
			if after[k] != v {
				t.Errorf("%s = %s, want %s", k, after[k], v)
			}
		}
		if strings.Contains(out, "kernel/pid_max") {
			t.Errorf("reported a value it did not change:\n%s", out)
		}
		if fuse != 0o666 || !strings.Contains(out, "opened /dev/fuse") {
			t.Errorf("/dev/fuse mode %o, out:\n%s", fuse, out)
		}
	})

	t.Run("a boot that carried them keeps what the image set", func(t *testing.T) {
		lowered := map[string]string{"vm/max_map_count": "262144"} // the image's sysctl.d
		out, after, fuse := run(t, "console=ttyS0"+guestSysctlArgs(vmRateLimitsFromEnv()), "#!/bin/sh\n# >>> pt-vm-baseline\n", lowered, 0o600)
		if after["vm/max_map_count"] != "262144" {
			t.Errorf("overrode the image's value: %s", after["vm/max_map_count"])
		}
		// Its pt-init opens /dev/fuse at boot; a 0600 here is someone's choice.
		if fuse != 0o600 || strings.TrimSpace(out) != "" {
			t.Errorf("acted on a current guest: fuse %o, out %q", fuse, out)
		}
	})
}
