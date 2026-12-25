package main

import (
	"errors"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// stubRestoreInit records the op's steps in order on a fake root.
func stubRestoreInit(t *testing.T, reseedErr error) (*[]string, string) {
	t.Helper()
	var steps []string
	root := t.TempDir()
	for _, d := range []string{"etc", "run"} {
		if err := os.MkdirAll(filepath.Join(root, d), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	savedAdd, savedReseed, savedMove, savedRoot, savedID, savedV6 := rngAddEntropy, rngReseed, restoreInitMove, restoreInitRoot, identityRoot, restoreInitIPv6
	t.Cleanup(func() {
		rngAddEntropy, rngReseed, restoreInitMove, restoreInitRoot, identityRoot, restoreInitIPv6 = savedAdd, savedReseed, savedMove, savedRoot, savedID, savedV6
	})
	restoreInitIPv6 = func(iface string, r req) {
		steps = append(steps, "ipv6 "+iface+" clear="+strconv.FormatBool(r.ClearIP6))
	}
	rngAddEntropy = func([]byte) error { steps = append(steps, "entropy"); return reseedErr }
	rngReseed = func() error { steps = append(steps, "reseed"); return nil }
	restoreInitMove = func(iface, ip string, prefix int, gw, mac string, beforeIPv4 func()) (moveReport, error) {
		steps = append(steps, "move "+iface+" "+ip+" "+mac)
		beforeIPv4()
		steps = append(steps, "v4")
		return moveReport{MAC: mac, Live: true, Settled: true, LinkLocal: "swapped", GARP: true}, nil
	}
	restoreInitRoot, identityRoot = root, root
	return &steps, root
}

func initReq() req {
	return req{Op: "restore_init", Entropy: make([]byte, 64), Identity: "sbx_new", NewIdentity: true,
		IP: "10.42.1.5", Mask: 16, Gateway: "10.42.0.1", Iface: "eth0", Mac: "02:42:0a:2a:01:05", ClearIP6: true,
		EnvFile: []byte("A=1\nPT_BROWSER_KIND=chrome\n"), GuardKind: "browser"}
}

// talk runs the op on one end of a pipe and returns the frames the host reads.
func talk(t *testing.T, r req) []resp {
	t.Helper()
	host, guest := net.Pipe()
	done := make(chan error, 1)
	go func() { done <- handleRestoreInit(guest, r); guest.Close() }()
	var out []resp
	for {
		var x resp
		if err := readJSON(host, &x, 2*time.Second); err != nil {
			break
		}
		out = append(out, x)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	return out
}

// The reseed comes first and the move only after it; the first answer says both;
// the env file, the guard kind and the identity follow in the second. On main there
// is no restore_init: the host asked for each in its own request.
func TestRestoreInitReseedsThenMovesThenWritesTheRest(t *testing.T) {
	steps, root := stubRestoreInit(t, nil)
	if err := os.WriteFile(filepath.Join(root, "etc", "machine-id"), []byte("0123456789abcdef0123456789abcdef\n"), 0o444); err != nil {
		t.Fatal(err)
	}
	frames := talk(t, initReq())
	if len(frames) != 2 {
		t.Fatalf("%d frames, want 2: %+v", len(frames), frames)
	}
	f1, f2 := frames[0], frames[1]
	if !f1.OK || f1.Reseed == nil || !f1.Reseed.Reseeded || f1.Move == nil || !f1.Move.Live || f1.Move.MAC != "02:42:0a:2a:01:05" {
		t.Fatalf("first answer %+v", f1)
	}
	if got := strings.Join(*steps, "|"); got != "entropy|reseed|move eth0 10.42.1.5 02:42:0a:2a:01:05|ipv6 eth0 clear=true|v4" {
		t.Fatalf("steps %s", got)
	}
	if !f2.OK || f2.Init == nil || !f2.Init.EnvWritten || f2.Init.Guard != "browser" || f2.Reseed == nil || !f2.Reseed.IdentityChanged {
		t.Fatalf("second answer %+v init %+v reseed %+v", f2, f2.Init, f2.Reseed)
	}
	if b, _ := os.ReadFile(filepath.Join(root, "etc", "pt-env")); string(b) != "A=1\nPT_BROWSER_KIND=chrome\n" {
		t.Fatalf("pt-env %q", b)
	}
	if _, err := os.Stat(filepath.Join(root, "etc", "pt-env.new")); !os.IsNotExist(err) {
		t.Fatal("the temp file was left behind")
	}
	if b, _ := os.ReadFile(filepath.Join(root, "run", "pt", "guard.kind")); string(b) != "browser\n" {
		t.Fatalf("guard.kind %q", b)
	}
	if b, _ := os.ReadFile(filepath.Join(root, "etc", "pt-identity")); string(b) != "sbx_new\n" {
		t.Fatalf("identity marker %q", b)
	}
	if b, _ := os.ReadFile(filepath.Join(root, "etc", "machine-id")); strings.HasPrefix(string(b), "0123456789abcdef") {
		t.Fatal("the machine-id was not replaced")
	}
}

// A guest that cannot reseed answers once, with the error, and moves nothing and
// writes nothing: the host refuses the clone, and nothing of it was made the
// sandbox's.
func TestRestoreInitWithoutAReseedDoesNothingElse(t *testing.T) {
	steps, root := stubRestoreInit(t, errors.New("operation not permitted"))
	frames := talk(t, initReq())
	if len(frames) != 1 || frames[0].OK || !strings.Contains(frames[0].Error, "reseed") {
		t.Fatalf("frames %+v", frames)
	}
	if got := strings.Join(*steps, "|"); got != "entropy" {
		t.Fatalf("steps after a failed reseed: %s", got)
	}
	for _, p := range []string{"etc/pt-env", "etc/pt-identity"} {
		if _, err := os.Stat(filepath.Join(root, p)); !os.IsNotExist(err) {
			t.Fatalf("%s written after a failed reseed", p)
		}
	}
}

// A malformed request is refused before the reseed (nothing done at all).
func TestRestoreInitRefusesABadRequest(t *testing.T) {
	steps, _ := stubRestoreInit(t, nil)
	r := initReq()
	r.Mac = "not-a-mac"
	frames := talk(t, r)
	if len(frames) != 1 || frames[0].OK || len(*steps) != 0 {
		t.Fatalf("frames %+v steps %v", frames, *steps)
	}
}

// A move that fails is reported with the reseed done (OK): the host moves the
// guest the old way, and the second half still runs.
func TestRestoreInitReportsAFailedMove(t *testing.T) {
	stubRestoreInit(t, nil)
	restoreInitMove = func(string, string, int, string, string, func()) (moveReport, error) {
		return moveReport{Error: "addr add: file exists"}, errors.New("addr add: file exists")
	}
	frames := talk(t, initReq())
	if len(frames) != 2 || !frames[0].OK || frames[0].Move == nil || frames[0].Move.Error == "" {
		t.Fatalf("frames %+v", frames)
	}
}
