package main

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"
)

func setBootPressureTestVMs(t *testing.T) {
	t.Helper()
	vmsMu.Lock()
	old := vms
	vms = map[string]*vmEntry{
		"existing-a": {cpu: 1},
		"existing-b": {cpu: 2},
		"booting":    {cpu: 4},
	}
	vmsMu.Unlock()
	t.Cleanup(func() {
		vmsMu.Lock()
		vms = old
		vmsMu.Unlock()
	})
}

func setPressureTestDir(t *testing.T, dir string) {
	t.Helper()
	old := pressureDir
	pressureDir = dir
	t.Cleanup(func() { pressureDir = old })
}

func TestWaitGuestReadyLogsPerBootHostPressureSeparately(t *testing.T) {
	dir := t.TempDir()
	for name, contents := range map[string]string{
		"cpu":    "some avg10=12.34 avg60=5.00 avg300=1.00 total=1\n",
		"io":     "some avg10=2.50 avg60=1.00 avg300=0.50 total=2\nfull avg10=1.00 avg60=0.50 avg300=0.25 total=1\n",
		"memory": "some avg10=0.75 avg60=0.25 avg300=0.10 total=3\n",
	} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(contents), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	setPressureTestDir(t, dir)
	setBootPressureTestVMs(t)

	pressure := bootPressureFields(240)
	out := captureAlertLog(t, func() {
		logWaitGuestReadyPerf("sbx_slow", 4883*time.Millisecond, 5001*time.Millisecond, 1, 4, pressure)
	})
	want := "[perf] sbx_slow waitGuestReady=4883ms total=5001ms (attempt 1/4)\n" +
		"[perf] sbx_slow boot-pressure attempt=1/4 psiCpuSomeAvg10=12.34 psiIoSomeAvg10=2.50 psiMemorySomeAvg10=0.75 runningVMs=3 vcpus=7/240\n"
	if out != want {
		t.Fatalf("per-boot pressure must accompany the unchanged wait timing line:\n got: %q\nwant: %q", out, want)
	}

	lines := strings.Split(strings.TrimSpace(out), "\n")
	timingFields := regexp.MustCompile(`[[:alnum:]]+=\d+ms`)
	if got := timingFields.FindAllString(lines[0], -1); len(got) != 2 || got[0] != "waitGuestReady=4883ms" || got[1] != "total=5001ms" {
		t.Fatalf("existing k=Nms parser no longer sees the timing line unchanged: %v", got)
	}
	if got := timingFields.FindString(lines[1]); got != "" {
		t.Fatalf("boot pressure must be on a separate non-timing line, matched %q", got)
	}
}

func TestBootPressureOmitsPSIWhenUnavailable(t *testing.T) {
	setPressureTestDir(t, t.TempDir()) // no pressure files: kernel has no PSI
	setBootPressureTestVMs(t)

	got := bootPressureFields(240)
	if got != "runningVMs=3 vcpus=7/240" {
		t.Fatalf("unavailable PSI fields must be omitted, got %q", got)
	}
}
