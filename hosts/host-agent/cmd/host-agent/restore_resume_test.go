package main

import (
	"strings"
	"testing"
)

// Both memory-restore paths must wait for CH's API to answer before they
// resume, and must fail when the resume fails. Dev h3 2026-12-04: the resume ran
// 160 ms into a restore while CH still refused connections on its socket, was
// logged as a warning, and the paused guest cost 20 s of agent wait plus a
// cold-boot fallback (a 31.6 s create in a 20-create burst).
func TestRestorePathsResumeOnlyAnAnsweringVMM(t *testing.T) {
	src := readSource(t, "snapshot.go")
	for _, fn := range []string{"func restoreCloneFrom(", "func restoreVM("} {
		body := funcBody(t, src, fn)
		wait := strings.Index(body, "waitCHAPIReady(sandboxID, apiSock, filepath.Join(jailDir, \"ch.log\"), cmd.Process.Pid)")
		resume := strings.Index(body, `chRemoteCtx(apiSock, 30*time.Second, "resume")`)
		if wait < 0 || resume < 0 || wait > resume {
			t.Fatalf("%s must wait for an answering CH API (waitCHAPIReady) before its resume", fn)
		}
		if strings.Contains(body, "os.Stat(apiSock)") {
			t.Fatalf("%s still waits for the socket FILE: it exists before CH accepts on it", fn)
		}
		if !strings.Contains(body[resume:resume+300], `return "", fmt.Errorf("resume after restore`) {
			t.Fatalf("%s must fail when the resume fails, not leave the guest paused", fn)
		}
	}
}

func TestResumeAlreadyRunningIsTheOnlyForgivenAnswer(t *testing.T) {
	for out, want := range map[string]bool{
		"Error: VM is not Paused": true,
		"VM state: Running":       true,
		"[2026-12-04T22:27:48Z ERROR ch_remote] Error opening HTTP socket: Connection refused (os error 111)": false,
		"": false,
	} {
		if got := resumeAlreadyRunning([]byte(out)); got != want {
			t.Fatalf("resumeAlreadyRunning(%q) = %v, want %v", out, got, want)
		}
	}
}
