package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

type hygieneRecord struct {
	path string
	req  reseedReq
}

// stubHygiene replaces the two guest paths with recorders answering native
// and exec in turn.
func stubHygiene(t *testing.T, native, exec func(reseedReq) (reseedResp, error)) *[]hygieneRecord {
	t.Helper()
	var calls []hygieneRecord
	prevN, prevE := hygieneNative, hygieneExec
	hygieneNative = func(_ context.Context, _ string, r reseedReq) (reseedResp, error) {
		r.Entropy = append([]byte(nil), r.Entropy...)
		calls = append(calls, hygieneRecord{"native", r})
		return native(r)
	}
	hygieneExec = func(_ context.Context, _ string, r reseedReq) (reseedResp, error) {
		r.Entropy = append([]byte(nil), r.Entropy...)
		calls = append(calls, hygieneRecord{"exec", r})
		return exec(r)
	}
	t.Cleanup(func() { hygieneNative, hygieneExec = prevN, prevE })
	return &calls
}

func okReseed(changed bool) func(reseedReq) (reseedResp, error) {
	return func(reseedReq) (reseedResp, error) {
		return reseedResp{OK: true, Reseed: &reseedReport{Reseeded: true, IdentityChanged: changed}}, nil
	}
}

func unexpected(t *testing.T) func(reseedReq) (reseedResp, error) {
	return func(reseedReq) (reseedResp, error) {
		t.Error("unexpected call")
		return reseedResp{}, errors.New("unexpected")
	}
}

func TestCloneHygieneSendsFreshEntropyAndTheModesIdentity(t *testing.T) {
	calls := stubHygiene(t, okReseed(true), unexpected(t))
	cases := []struct {
		mode        hygieneMode
		identity    string
		newIdentity bool
	}{
		{hygieneSharedImage, "sbx_1", true},
		{hygieneNewDisk, "sbx_1", true},
		{hygieneAdoptDisk, "sbx_1", false},
		{hygieneReplayedImage, "", false},
	}
	seen := map[string]bool{}
	for _, c := range cases {
		*calls = nil
		if _, err := guestCloneHygiene("sbx_1", c.mode); err != nil {
			t.Fatalf("%s: %v", c.mode, err)
		}
		want := 2
		if c.identity == "" {
			want = 1
		}
		if len(*calls) != want {
			t.Fatalf("%s: %d calls, want %d", c.mode, len(*calls), want)
		}
		if r := (*calls)[0].req; r.Identity != "" || r.NewIdentity {
			t.Fatalf("%s: the first call must be the CRNG reseed alone, got %+v", c.mode, r)
		}
		if want == 2 {
			if r := (*calls)[1].req; r.Identity != c.identity || r.NewIdentity != c.newIdentity {
				t.Fatalf("%s: identity call %+v", c.mode, r)
			}
		}
		for _, call := range *calls {
			r := call.req
			if r.Op != "reseed" || len(r.Entropy) != hygieneEntropyBytes || strings.Count(string(r.Entropy), "\x00") == len(r.Entropy) {
				t.Fatalf("%s: request %+v", c.mode, r)
			}
			if seen[string(r.Entropy)] {
				t.Fatalf("%s: entropy reused across calls", c.mode)
			}
			seen[string(r.Entropy)] = true
		}
	}
}

func TestCloneHygieneSkipsTheIdentityOfADiskAlreadyThisSandboxs(t *testing.T) {
	calls := stubHygiene(t, func(r reseedReq) (reseedResp, error) {
		return reseedResp{OK: true, Reseed: &reseedReport{Reseeded: true, Marker: "sbx_same"}}, nil
	}, unexpected(t))
	if _, err := guestCloneHygiene("sbx_same", hygieneNewDisk); err != nil {
		t.Fatal(err)
	}
	if len(*calls) != 1 {
		t.Fatalf("%d calls: a disk marked for this sandbox needs no identity call", len(*calls))
	}
}

func TestCloneHygieneBringsAPregeneratedRSAKey(t *testing.T) {
	prev := rsaHostKeys
	// The key is made only once the first call is done. take() starts the
	// pool's fill goroutine and looks at the pool right after; an instant
	// generator could fill it in between and hand the first call a key
	// (CI, PR 2517: "first identity call carried"; 129 of 3,000 runs under
	// -race and load). A real RSA-3072 key takes far longer than that look.
	made := make(chan struct{})
	rsaHostKeys = &hostKeyPool{size: 1, gen: func() (providedKey, error) {
		<-made
		return providedKey{Private: "PRIV", Public: "ssh-rsa AAAA", Bits: rsaHostKeyBits}, nil
	}}
	t.Cleanup(func() { rsaHostKeys = prev })
	calls := stubHygiene(t, func(r reseedReq) (reseedResp, error) {
		return reseedResp{OK: true, Reseed: &reseedReport{Reseeded: true, Marker: "sbx_builder", RSAHostBits: rsaHostKeyBits}}, nil
	}, unexpected(t))
	// The first one starts the pool and finds it empty: that guest makes its own.
	if _, err := guestCloneHygiene("sbx_a", hygieneSharedImage); err != nil {
		t.Fatal(err)
	}
	if k := (*calls)[1].req.SSHHostKeys; k != nil {
		t.Fatalf("first identity call carried %v", k)
	}
	close(made)
	for i := 0; i < 100 && len(rsaHostKeys.ch) == 0; i++ {
		time.Sleep(10 * time.Millisecond)
	}
	*calls = nil
	if _, err := guestCloneHygiene("sbx_b", hygieneSharedImage); err != nil {
		t.Fatal(err)
	}
	if k, ok := (*calls)[1].req.SSHHostKeys["rsa"]; !ok || k.Private != "PRIV" {
		t.Fatalf("second identity call did not carry the pooled key: %+v", (*calls)[1].req)
	}
}

func TestNewRSAHostKeyIsAnOpenSSHKeyPair(t *testing.T) {
	if testing.Short() {
		t.Skip("RSA-3072 generation")
	}
	k, err := newRSAHostKey()
	if err != nil {
		t.Fatal(err)
	}
	signer, err := ssh.ParsePrivateKey([]byte(k.Private))
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.TrimSpace(string(ssh.MarshalAuthorizedKey(signer.PublicKey()))); got != k.Public || k.Bits != 3072 {
		t.Fatalf("public half %q does not match the private key", k.Public)
	}
}

func TestCloneHygieneFallsBackToExecOnAnOldAgent(t *testing.T) {
	calls := stubHygiene(t,
		func(reseedReq) (reseedResp, error) { return reseedResp{OK: false, Error: "unknown op: reseed"}, nil },
		okReseed(true))
	out, err := guestCloneHygiene("sbx_old", hygieneSharedImage)
	if err != nil {
		t.Fatal(err)
	}
	// native (unknown op) -> exec for the reseed, then straight to exec for
	// the identity.
	if out.path != "exec" || len(*calls) != 3 || (*calls)[1].path != "exec" || (*calls)[2].path != "exec" {
		t.Fatalf("path %s calls %+v", out.path, *calls)
	}
	if string((*calls)[0].req.Entropy) != string((*calls)[1].req.Entropy) || (*calls)[2].req.Identity != "sbx_old" {
		t.Fatal("the exec fallback must carry the same request")
	}
}

func TestCloneHygieneErrorsWhenTheCRNGWasNotReseeded(t *testing.T) {
	for name, native := range map[string]func(reseedReq) (reseedResp, error){
		"dial": func(reseedReq) (reseedResp, error) { return reseedResp{}, errors.New("guest vsock: connection reset") },
		"refused": func(reseedReq) (reseedResp, error) {
			return reseedResp{OK: false, Error: "reseed: RNDRESEEDCRNG: operation not permitted"}, nil
		},
		"unconfirmed": func(reseedReq) (reseedResp, error) { return reseedResp{OK: true}, nil },
	} {
		stubHygiene(t, native, unexpected(t))
		if _, err := guestCloneHygiene("sbx_x", hygieneSharedImage); err == nil {
			t.Fatalf("%s: no error", name)
		}
	}
	// An old agent whose exec path fails is an error too: the caller decides.
	stubHygiene(t,
		func(reseedReq) (reseedResp, error) { return reseedResp{OK: false, Error: "unknown op: reseed"}, nil },
		func(reseedReq) (reseedResp, error) {
			return reseedResp{}, errors.New("stage agent: no space left on device")
		})
	if _, err := guestCloneHygiene("sbx_x", hygieneSharedImage); err == nil {
		t.Fatal("failed exec fallback reported success")
	}
}

func TestSnapshotIsDiskOnly(t *testing.T) {
	prev := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = prev })
	dir := filepath.Join(dataRoot, "snapshots", "sbx_src", "snap_1")
	_ = os.MkdirAll(dir, 0o755)
	if snapshotIsDiskOnly("sbx_src", "snap_1") {
		t.Fatal("a snapshot without snap-meta.json is a memory image")
	}
	b, _ := json.Marshal(map[string]any{"diskOnly": true, "cpu": 1, "ramMb": 512})
	_ = os.WriteFile(filepath.Join(dir, "snap-meta.json"), b, 0o644)
	if !snapshotIsDiskOnly("sbx_src", "snap_1") {
		t.Fatal("disk-only snapshot not recognised")
	}
}

// The reseed must precede everything that can let anyone reach a restored
// clone: the bridge attach, the env write and the success return; and a failed
// reseed must stop the VM. A same-sandbox start must not call it at all.
func TestCloneHygieneOrderingInTheRestorePaths(t *testing.T) {
	clone := funcBody(t, readSource(t, "snapshot.go"), "func restoreCloneFrom(")
	hyg := strings.Index(clone, "startCloneHygiene(sandboxID, hygieneSharedImage)")
	if hyg < 0 {
		t.Fatal("restoreClone does not run clone hygiene")
	}
	for _, later := range []string{"setGuestMAC(sandboxID, newMac)", `"op": "reconfigure_net"`, "attachTAPBridge(tapName", "writeGuestEnv(", "finishHygiene()", "return newIP, nil"} {
		if i := strings.Index(clone, later); i < 0 || i < hyg {
			t.Fatalf("%q must come after the reseed", later)
		}
	}
	if fin, ret := strings.Index(clone, "finishHygiene()"), strings.Index(clone, "return newIP, nil"); fin > ret {
		t.Fatal("the identity half must be waited for before the clone is returned")
	}
	if !strings.Contains(clone[hyg:hyg+200], "stopVM(sandboxID)") {
		t.Fatal("a failed reseed must stop the clone")
	}
	main := readSource(t, "main.go")
	start := main[strings.Index(main, `case "sandbox.start":`):strings.Index(main, `case "sandbox.resize_boot":`)]
	if strings.Contains(start, "guestCloneHygiene") {
		t.Fatal("a same-sandbox start must keep its identity: no clone hygiene there")
	}
	create := main[strings.Index(main, `case "sandbox.create":`):strings.Index(main, `case "sandbox.exec":`)]
	h := strings.Index(create, "guestCloneHygiene(")
	run := strings.Index(create, `"state": "running"`)
	if h < 0 || run < h {
		t.Fatal("sandbox.create must run clone hygiene before reporting running")
	}
}

func TestStartCloneHygieneReseedsFirstThenIdentity(t *testing.T) {
	calls := stubHygiene(t, okReseed(true), unexpected(t))
	finish, native, err := startCloneHygiene("sbx_w", hygieneSharedImage)
	if err != nil {
		t.Fatal(err)
	}
	if !native {
		t.Fatal("an agent that answered the reseed itself is native")
	}
	out := finish()
	if len(*calls) != 2 {
		t.Fatalf("%d calls", len(*calls))
	}
	if r := (*calls)[0].req; r.Identity != "" || r.NewIdentity {
		t.Fatalf("first call must be the CRNG reseed alone, got %+v", r)
	}
	if r := (*calls)[1].req; r.Identity != "sbx_w" || !r.NewIdentity {
		t.Fatalf("second call must carry the new identity, got %+v", r)
	}
	if !out.report.IdentityChanged {
		t.Fatal("finish must return the identity call's outcome")
	}
	// A reseed that fails is returned before any identity work starts.
	calls = stubHygiene(t, func(reseedReq) (reseedResp, error) { return reseedResp{}, errors.New("EOF") }, unexpected(t))
	if _, _, err := startCloneHygiene("sbx_w", hygieneSharedImage); err == nil || len(*calls) != 1 {
		t.Fatalf("err %v calls %d", err, len(*calls))
	}
}

// The restore skips its shell MAC restamp only for a native agent, which sets
// the MAC inside reconfigure_net. An agent that needed the staged exec for the
// reseed predates that, so it must not be reported native.
func TestStartCloneHygieneReportsANativeAgentOnlyWhenItAnswered(t *testing.T) {
	stubHygiene(t,
		func(reseedReq) (reseedResp, error) { return reseedResp{OK: false, Error: "unknown op: reseed"}, nil },
		okReseed(true))
	finish, native, err := startCloneHygiene("sbx_old", hygieneSharedImage)
	if err != nil {
		t.Fatal(err)
	}
	finish()
	if native {
		t.Fatal("an agent that needed the staged exec was reported native: its clone would keep the baked MAC")
	}
	clone := funcBody(t, readSource(t, "snapshot.go"), "func restoreCloneFrom(")
	if !strings.Contains(clone, "if !(img.fastNet && nativeAgent) {\n\t\t\tsetGuestMAC(sandboxID, newMac)\n\t\t}") {
		t.Fatal("restoreCloneFrom must restamp the MAC by shell unless the org asked for fastNet AND the agent is native")
	}
	// Off by default: only the restore_clone payload's fastNet turns it on, and
	// every other path (restoreClone, forks) restores with fastNet false (and no
	// CPU headroom, restore_cpu_headroom.go, and no burst, cpu_burst.go).
	if !strings.Contains(funcBody(t, readSource(t, "snapshot.go"), "func restoreClone("),
		"return restoreCloneOpts(sandboxID, templateName, cpu, ramMb, envVars, egress, false, 0, false, 0, false, false, 0, \"\", false)") {
		t.Fatal("restoreClone must restore without fastNet")
	}
	if !strings.Contains(readSource(t, "main.go"), "restoreCloneOpts(p.SandboxID, p.TemplateName, p.Cpu, p.RamMb, p.EnvVars, p.Egress, p.FastNet, p.CpuHeadroom, p.ExecPriority, p.CpuMax, p.HolesNative, p.DeferChores, p.HotRefine, p.OrgID, p.OneTrip)") {
		t.Fatal("restore_clone must pass the payload's fastNet, cpuHeadroom, execPriority, cpuMax, holesNative, deferChores, hotRefine, orgId and oneTrip and nothing else")
	}
}

func TestCloneHygieneDoesNotStageAnAgentIntoAColdBoot(t *testing.T) {
	calls := stubHygiene(t,
		func(reseedReq) (reseedResp, error) { return reseedResp{OK: false, Error: "unknown op: reseed"}, nil },
		unexpected(t))
	for _, m := range []hygieneMode{hygieneNewDisk, hygieneAdoptDisk} {
		*calls = nil
		if _, err := guestCloneHygiene("sbx_cold", m); err == nil {
			t.Fatalf("%s: an old agent's cold boot reported a reseed", m)
		}
		if len(*calls) != 1 {
			t.Fatalf("%s: %d calls, want the native attempt only", m, len(*calls))
		}
	}
}
