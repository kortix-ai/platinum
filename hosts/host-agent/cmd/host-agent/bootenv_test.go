package main

// A volume root never receives the env or the egress CA on its disk: they are
// staged and sent over vsock (run_env) once the guest answers. A template clone
// keeps the offline debugfs write.

import (
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
)

type fakeGuestFS struct {
	mu    sync.Mutex
	calls []guestFSTool
}

func (f *fakeGuestFS) n() int { f.mu.Lock(); defer f.mu.Unlock(); return len(f.calls) }

// withBootEnvFixture isolates dataRoot, the pending env, the guestfs runner
// and the vsock sender for one test.
// sendRunEnvReal is the production sender, before any test replaces it.
var sendRunEnvReal = sendRunEnv

func withBootEnvFixture(t *testing.T, sandboxID string, env map[string]string) (*fakeGuestFS, *[]runEnvRequest, *runEnvReply, *error) {
	t.Helper()
	prevRoot := dataRoot
	dataRoot = t.TempDir()
	if err := os.MkdirAll(filepath.Join(dataRoot, "vms", sandboxID), 0o755); err != nil {
		t.Fatal(err)
	}
	envVarsMu.Lock()
	if env != nil {
		pendingEnvVars[sandboxID] = env
	}
	envVarsMu.Unlock()
	fake := &fakeGuestFS{}
	prevHook := guestFSRunHook
	guestFSRunHook = func(tool guestFSTool) ([]byte, error) {
		fake.mu.Lock()
		fake.calls = append(fake.calls, tool)
		fake.mu.Unlock()
		return nil, nil
	}
	var sent []runEnvRequest
	reply := runEnvReply{OK: true}
	var sendErr error
	prevSend := sendRunEnv
	sendRunEnv = func(id string, r runEnvRequest, _ time.Duration) (runEnvReply, error) {
		if id != sandboxID {
			t.Errorf("run_env sent to %s", id)
		}
		sent = append(sent, r)
		return reply, sendErr
	}
	t.Cleanup(func() {
		dataRoot, guestFSRunHook, sendRunEnv = prevRoot, prevHook, prevSend
		clearPendingEnv(sandboxID)
		forgetVolRootBoot(sandboxID)
		releaseSandboxCAHandle(sandboxID)
	})
	return fake, &sent, &reply, &sendErr
}

func transformPolicy() *egresspolicy.Wire {
	return &egresspolicy.Wire{V: 2, Proxy: true, Rules: []egresspolicy.Rule{{Host: "api.example.com", Headers: map[string]string{"Authorization": "Bearer x"}}}}
}

func captureBootEnvLog(t *testing.T) *bytes.Buffer {
	t.Helper()
	var buf bytes.Buffer
	prev := log.Writer()
	log.SetOutput(&buf)
	t.Cleanup(func() { log.SetOutput(prev) })
	return &buf
}

// THE CONTRACT: a volume root's boot runs no e2fsprogs tool at all, and its
// env and CA wait for vsock delivery instead.
func TestVolumeRootBootMakesNoDebugfsCall(t *testing.T) {
	const id = "sbx_volroot_env"
	fake, _, _, _ := withBootEnvFixture(t, id, map[string]string{"API_TOKEN": "s3cr3t", "PROMPT": "a\nb"})
	jail := filepath.Join(dataRoot, "vms", id)
	if err := prepareBootEnv(id, "/dev/fake-volume-node", jail, true, transformPolicy()); err != nil {
		t.Fatalf("a volume root boot must not fail on env: %v", err)
	}
	if n := fake.n(); n != 0 {
		t.Fatalf("volume root boot ran %d e2fsprogs tool(s), first %v", n, fake.calls[0].Argv)
	}
	runEnvMu.Lock()
	st := runEnvStaged[id]
	runEnvMu.Unlock()
	if st == nil || !st.req.RunEnvSet || strings.Join(st.req.Env, "|") != "API_TOKEN=s3cr3t|PROMPT=a\nb" {
		t.Fatalf("env not staged for vsock: %+v", st)
	}
	if st.ca == nil || !strings.Contains(st.req.CACert, "BEGIN CERTIFICATE") || strings.Contains(st.req.CACert, "PRIVATE") {
		t.Fatalf("CA certificate (only) must be staged: %+v", st.req)
	}
	if !bootsFromVolume(id) {
		t.Fatal("the boot is not recorded as a volume root")
	}
}

// The other half: a template clone still gets /etc/pt-env written offline.
func TestTemplateCloneBootStillWritesPtEnv(t *testing.T) {
	const id = "sbx_clone_env"
	fake, sent, _, _ := withBootEnvFixture(t, id, map[string]string{"API_TOKEN": "s3cr3t"})
	jail := filepath.Join(dataRoot, "vms", id)
	if err := prepareBootEnv(id, filepath.Join(jail, "rootfs.ext4"), jail, false, nil); err != nil {
		t.Fatal(err)
	}
	if fake.n() != 1 || fake.calls[0].Argv[0] != "debugfs" || !strings.Contains(string(fake.calls[0].Stdin), "write ") {
		t.Fatalf("want one debugfs write, got %d calls", fake.n())
	}
	if len(*sent) != 0 || bootsFromVolume(id) {
		t.Fatal("a template clone must not use run_env")
	}
	if err := deliverStagedRunEnv(id); err != nil || len(*sent) != 0 {
		t.Fatalf("nothing staged, nothing sent: %v %v", err, *sent)
	}
}

// A key that fails envKeyRE is reported, not silently dropped.
func TestRefusedEnvKeyIsReported(t *testing.T) {
	const id = "sbx_badkey_env"
	_, _, _, _ = withBootEnvFixture(t, id, map[string]string{"GOOD": "1", "BAD-KEY": "secret-value", "1X": "v"})
	buf := captureBootEnvLog(t)
	if err := prepareBootEnv(id, "/dev/x", filepath.Join(dataRoot, "vms", id), true, nil); err != nil {
		t.Fatal(err)
	}
	out := buf.String()
	if !strings.Contains(out, `2 env key(s) refused`) || !strings.Contains(out, `"BAD-KEY"`) || !strings.Contains(out, `"1X"`) {
		t.Fatalf("refused keys not reported: %q", out)
	}
	if strings.Contains(out, "secret-value") {
		t.Fatal("a value reached the log")
	}
	kv, rejected := validBootEnv(map[string]string{"B": "2", "A": "1", "A-B": "3"})
	if strings.Join(kv, ",") != "A=1,B=2" || strings.Join(rejected, ",") != "A-B" {
		t.Fatalf("validBootEnv = %v %v", kv, rejected)
	}
}

// The guest's own refusals are reported too.
func TestGuestRefusedKeysAreReported(t *testing.T) {
	const id = "sbx_guest_refused"
	_, _, reply, _ := withBootEnvFixture(t, id, nil)
	reply.Rejected = []string{"WEIRD.KEY"}
	buf := captureBootEnvLog(t)
	if err := runEnv(id, runEnvRequest{RunEnvSet: true}); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(buf.String(), `"WEIRD.KEY"`) {
		t.Fatalf("guest refusal not reported: %q", buf.String())
	}
}

func TestStagedRunEnvIsDeliveredOnceAndProvesTheCA(t *testing.T) {
	const id = "sbx_deliver_env"
	_, sent, _, _ := withBootEnvFixture(t, id, map[string]string{"A": "1"})
	jail := filepath.Join(dataRoot, "vms", id)
	if err := prepareBootEnv(id, "/dev/x", jail, true, transformPolicy()); err != nil {
		t.Fatal(err)
	}
	if err := deliverStagedRunEnv(id); err != nil {
		t.Fatal(err)
	}
	if len(*sent) != 1 || (*sent)[0].CACert == "" || strings.Join((*sent)[0].Env, ",") != "A=1" {
		t.Fatalf("sent %+v", *sent)
	}
	if err := deliverStagedRunEnv(id); err != nil || len(*sent) != 1 {
		t.Fatalf("a second ready ping must not resend: %v %d", err, len(*sent))
	}
	caMu.Lock()
	c := caCache[id]
	caMu.Unlock()
	if !caPreparedForBoot(id, c) {
		t.Fatal("delivered CA not recorded as reaching the guest")
	}
}

// A new boot forgets the previous boot's proof: the tmpfs is empty again.
func TestVolumeRootBootForgetsOldCAProof(t *testing.T) {
	const id = "sbx_ca_proof"
	_, _, _, _ = withBootEnvFixture(t, id, nil)
	jail := filepath.Join(dataRoot, "vms", id)
	ca, err := loadOrCreateSandboxCA(id, jail)
	if err != nil {
		t.Fatal(err)
	}
	if err := recordGuestCAReady(id, ca); err != nil {
		t.Fatal(err)
	}
	if err := prepareBootEnv(id, "/dev/x", jail, true, transformPolicy()); err != nil {
		t.Fatal(err)
	}
	if caPreparedForBoot(id, ca) {
		t.Fatal("an earlier boot's CA proof survived into a fresh tmpfs")
	}
}

func TestDeliveryFailureKeepsItStaged(t *testing.T) {
	const id = "sbx_deliver_fail"
	_, sent, _, sendErr := withBootEnvFixture(t, id, map[string]string{"A": "1"})
	if err := prepareBootEnv(id, "/dev/x", filepath.Join(dataRoot, "vms", id), true, nil); err != nil {
		t.Fatal(err)
	}
	*sendErr = errors.New("connection reset")
	if err := deliverStagedRunEnv(id); err == nil {
		t.Fatal("a failed delivery must keep the guest from being ready")
	}
	*sendErr = nil
	if err := deliverStagedRunEnv(id); err != nil || len(*sent) != 2 {
		t.Fatalf("retry: %v sent=%d", err, len(*sent))
	}
}

func TestOldAgentWithoutRunEnvBootsLoudly(t *testing.T) {
	const id = "sbx_old_agent"
	_, _, reply, _ := withBootEnvFixture(t, id, map[string]string{"A": "1"})
	jail := filepath.Join(dataRoot, "vms", id)
	if err := prepareBootEnv(id, "/dev/x", jail, true, transformPolicy()); err != nil {
		t.Fatal(err)
	}
	*reply = runEnvReply{OK: false, Error: "unknown op: run_env"}
	buf := captureBootEnvLog(t)
	if err := deliverStagedRunEnv(id); err != nil {
		t.Fatalf("an old agent must not fail the boot: %v", err)
	}
	if !strings.Contains(buf.String(), "WITHOUT its env") {
		t.Fatalf("not loud: %q", buf.String())
	}
	caMu.Lock()
	c := caCache[id]
	caMu.Unlock()
	if caPreparedForBoot(id, c) {
		t.Fatal("a CA the guest never got was recorded as installed")
	}
}

// Live trust changes on a running volume root go over vsock too.
func TestLiveCAOnVolumeRootUsesRunEnv(t *testing.T) {
	const id = "sbx_live_ca"
	_, sent, _, _ := withBootEnvFixture(t, id, nil)
	jail := filepath.Join(dataRoot, "vms", id)
	runEnvMu.Lock()
	volRootBoot[id] = true
	runEnvMu.Unlock()
	ca, err := loadOrCreateSandboxCA(id, jail)
	if err != nil {
		t.Fatal(err)
	}
	if err := installCAInGuest(id, ca); err != nil {
		t.Fatal(err)
	}
	removeCAFromGuest(id)
	if err := writeGuestEnv(id, map[string]string{"K": "v"}); err != nil {
		t.Fatal(err)
	}
	if len(*sent) != 3 || (*sent)[0].CACert != string(ca.pemCert) || !(*sent)[1].ClearCA ||
		!(*sent)[2].RunEnvSet || strings.Join((*sent)[2].Env, ",") != "K=v" {
		t.Fatalf("sent %+v", *sent)
	}
}

// End to end over the real vsock client: the readiness wait delivers the
// staged run env, in the invm-agent's wire names, before it says ready.
func TestReadyWaitDeliversRunEnvOverVsock(t *testing.T) {
	const id = "sbx_wire"
	withBootEnvFixture(t, id, map[string]string{"API_TOKEN": "s3cr3t"})
	sendRunEnv = sendRunEnvReal // the real client this time
	short, err := os.MkdirTemp("", "pt")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(short) })
	dataRoot = short
	jail := filepath.Join(dataRoot, "vms", id)
	if err := os.MkdirAll(jail, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := prepareBootEnv(id, "/dev/x", jail, true, transformPolicy()); err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("unix", filepath.Join(jail, "vsock.sock"))
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	got := make(chan map[string]any, 4)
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
				_, _ = c.Write([]byte("OK 1\n"))
				for {
					var m map[string]any
					if readJSON(c, &m, 5*time.Second) != nil {
						return
					}
					if m["op"] == "run_env" {
						got <- m
					}
					_ = writeJSON(c, map[string]any{"ok": true, "exit_code": 0})
				}
			}(c)
		}
	}()
	vmsMu.Lock()
	vms[id] = &vmEntry{jailDir: jail}
	vmsMu.Unlock()
	t.Cleanup(func() { vmsMu.Lock(); delete(vms, id); vmsMu.Unlock() })

	if !waitForGuestReady(id, 5*time.Second) {
		t.Fatal("guest not ready")
	}
	select {
	case m := <-got:
		env, _ := m["env"].([]any)
		if m["run_env_set"] != true || len(env) != 1 || env[0] != "API_TOKEN=s3cr3t" ||
			!strings.Contains(fmt.Sprint(m["ca_cert"]), "BEGIN CERTIFICATE") {
			t.Fatalf("run_env on the wire: %v", m)
		}
	default:
		t.Fatal("ready without delivering the run env")
	}
	caMu.Lock()
	c := caCache[id]
	caMu.Unlock()
	if !caPreparedForBoot(id, c) {
		t.Fatal("CA not recorded after delivery")
	}
}

// A host-agent restart forgets the in-memory record, and the volume daemon
// may not answer the fallback. The jail's marker still routes trust and env
// over vsock: the template path would write them onto the volume.
func TestVolumeRootSurvivesHostAgentRestart(t *testing.T) {
	const id = "sbx_restart_volroot"
	fake, sent, _, _ := withBootEnvFixture(t, id, nil)
	jail := filepath.Join(dataRoot, "vms", id)
	if err := prepareBootEnv(id, "/dev/x", jail, true, nil); err != nil {
		t.Fatal(err)
	}
	runEnvMu.Lock()
	delete(volRootBoot, id) // the restart
	runEnvMu.Unlock()
	if !bootsFromVolume(id) {
		t.Fatal("after a restart the volume root is taken for a template clone")
	}
	ca, err := loadOrCreateSandboxCA(id, jail)
	if err != nil {
		t.Fatal(err)
	}
	if err := installCAInGuest(id, ca); err != nil {
		t.Fatal(err)
	}
	if len(*sent) != 1 || (*sent)[0].CACert == "" || fake.n() != 0 {
		t.Fatalf("CA install after restart: run_env=%d guestfs=%d", len(*sent), fake.n())
	}

	// The next boot of the same jail from a template clears the marker.
	if err := prepareBootEnv(id, filepath.Join(jail, "rootfs.ext4"), jail, false, nil); err != nil {
		t.Fatal(err)
	}
	runEnvMu.Lock()
	delete(volRootBoot, id)
	runEnvMu.Unlock()
	if bootsFromVolume(id) {
		t.Fatal("a template boot kept the root-volume marker")
	}
}
