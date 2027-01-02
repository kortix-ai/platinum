package main

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"maps"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// The real thing: VMs from the builder image. Needs root, /dev/kvm, a host's data
// directory with the guest kernel, the bridge (infra/03-network.sh) and the image
// (infra/build-vm/build-image.sh):
//
//	PT_L2_ISOLATION=enforce PT_BUILD_VM_E2E=1 go test ./cmd/host-agent -run TestBuildVME2E -v
func buildVMHost(t *testing.T) {
	t.Helper()
	if os.Getenv("PT_BUILD_VM_E2E") != "1" {
		t.Skip("needs a host: PT_BUILD_VM_E2E=1 (see the comment)")
	}
	old, procs := dataRoot, chProcRoot
	dataRoot, chProcRoot = "/var/platinum/data", "/proc" // the VMs are this machine's
	kver, _ := filepath.Glob(filepath.Join(guestKmodDir(), "modules", "*"))
	if len(kver) != 1 {
		t.Fatalf("no guest kernel modules: %v", kver)
	}
	if _, err := ensureGuestKmodImage(filepath.Base(kver[0])); err != nil {
		t.Fatal(err)
	}
	for _, ensure := range []func() error{ensureL2Isolation, ensureEgressGuard, ensureGuestInput} { // as at the agent's start
		if err := ensure(); err != nil {
			t.Fatal(err)
		}
	}
	ensureAntispoof()
	initLaunchMode()
	t.Cleanup(func() {
		buildVMPlaces <- struct{}{} // the last one is gone
		<-buildVMPlaces
		left, _ := filepath.Glob(filepath.Join(dataRoot, "vms", buildVMPrefix+"*"))
		taps, _ := exec.Command("sh", "-c", "ip -o link | grep -o 'pt-tap-5[0-9]*'").Output()
		vmms, _ := scanVMs()
		maps.DeleteFunc(vmms, func(id string, _ []int) bool { return !isBuildVM(id) })
		rules, _ := exec.Command("sh", "-c", "nft list ruleset 2>/dev/null | grep pt-tap-5").Output()
		if len(left) > 0 || len(taps) > 0 || len(vmms) > 0 || len(rules) > 0 || usedIPCount() > 0 {
			t.Errorf("left behind: jails %v, taps %q, processes %v, rules %q, %d addresses", left, taps, vmms, rules, usedIPCount())
		}
		dataRoot, chProcRoot = old, procs
	})
}

// buildVMNeighbours puts a server at a public address of this host, in both families, and one in
// a private network behind it.
func buildVMNeighbours(t *testing.T) {
	t.Helper()
	const up = `set -e
		ip link add bvm-pub type dummy; ip link set bvm-pub up
		ip addr add 203.0.113.5/32 dev bvm-pub; ip -6 addr add 2001:db8::5/64 dev bvm-pub nodad
		ip netns add bvm; ip link add bvm-a type veth peer name bvm-b netns bvm; ip link set bvm-a up
		ip addr add 172.31.9.1/24 dev bvm-a
		ip -n bvm addr add 172.31.9.9/24 dev bvm-b; ip -n bvm link set bvm-b up; ip -n bvm route add default via 172.31.9.1`
	down := func() { _ = exec.Command("sh", "-c", "ip link del bvm-pub; ip netns del bvm; ip link del bvm-a").Run() }
	down()
	t.Cleanup(down)
	if out, err := exec.Command("sh", "-c", up).CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	const serve = "import socket;s=socket.create_server(('::',443),family=socket.AF_INET6,dualstack_ipv6=True)\nwhile 1:s.accept()"
	for _, argv := range [][]string{{"python3", "-c", serve}, {"ip", "netns", "exec", "bvm", "python3", "-c", serve}} {
		srv := exec.Command(argv[0], argv[1:]...)
		if err := srv.Start(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = srv.Process.Kill(); _ = srv.Wait() })
	}
	for _, a := range []string{"203.0.113.5:443", "172.31.9.9:443", "[2001:db8::5]:443"} {
		var c net.Conn
		var err error
		for range 50 {
			if c, err = net.DialTimeout("tcp", a, time.Second); err == nil {
				_ = c.Close()
				break
			}
			time.Sleep(50 * time.Millisecond)
		}
		if err != nil {
			t.Fatalf("not even the host reaches %s: %v", a, err)
		}
	}
}

func TestBuildVME2E(t *testing.T) {
	buildVMHost(t)
	run := func(ctx context.Context, script, stdin string, collect func(jail string, result []byte) error) (string, error) {
		var log bytes.Buffer
		err := runBuildVM(ctx, buildVMJob{
			RootDiskGb: 20,
			Disks: func(_ context.Context, jail string) error {
				if err := os.WriteFile(filepath.Join(jail, "build-ctx.ro.raw"), append([]byte("the source"), make([]byte, 4096-10)...), 0o600); err != nil {
					return err
				}
				out, err := os.Create(filepath.Join(jail, "build-out.raw"))
				if err != nil {
					return err
				}
				defer out.Close()
				return out.Truncate(64 << 20)
			},
			Cmd: []string{"bash", "-c", script}, Stdin: func(context.Context) ([]byte, error) { return []byte(stdin), nil },
			Log:     func(b []byte) { log.Write(b) },
			Collect: func(_ context.Context, jail string, result []byte) error { return collect(jail, result) },
		})
		return log.String(), err
	}
	none := func(string, []byte) error { t.Error("collected"); return nil }
	const disk = `disk() { for b in /sys/block/vd*; do [ "$(cat $b/serial)" = "pt-build-$1" ] && echo /dev/${b##*/}; done; }; `

	t.Run("in and out", func(t *testing.T) {
		buildVMNeighbours(t)
		t0 := time.Now()
		log, err := run(context.Background(), disk+`read -r secret; head -c 10 "$(disk ctx)"; echo
			! echo x 2>/dev/null > "$(disk ctx)" || echo "wrote the source"
			printf 'from %s' "$secret" | dd of="$(disk out)" conv=fsync status=none
			ls /dev/vd*; nproc; free -g | awk '/Mem/{print $2" GiB"}'; ip -4 -o addr show eth0 | wc -l
			reach() { timeout ${3:-1} bash -c "</dev/tcp/$1/$2" 2>/dev/null && echo "reached $1"; }
			reach github.com 443 5; reach 203.0.113.5 443; reach 172.31.9.9 443; reach 10.42.0.1 443
			ip -6 addr add 2001:db8::9/64 dev eth0; ip -6 route replace default dev eth0; reach 2001:db8::5 443; ping -c1 -W2 10.42.0.1 >/dev/null && echo "gateway answers"
			echo result >&2`, "s3cret\n", func(jail string, result []byte) error {
			b, err := os.ReadFile(filepath.Join(jail, "build-out.raw"))
			if err != nil || !strings.HasPrefix(string(b), "from s3cret") || len(b) != 64<<20 || string(result) != "result\n" {
				t.Errorf("collected %d bytes, %.20q, result %q, %v", len(b), b, result, err)
			}
			return nil
		})
		t.Logf("%s, whole life:\n%s", time.Since(t0).Round(time.Millisecond), log)
		if err != nil || !strings.HasPrefix(log, "the source\n") || strings.Contains(log, "wrote the source") ||
			strings.Count(log, "reached") != 1 || !strings.Contains(log, "reached github.com\n") || !strings.Contains(log, "gateway answers") {
			t.Errorf("err = %v", err)
		}
	})
	t.Run("a failed build", func(t *testing.T) {
		var e *buildVMExit
		if _, err := run(context.Background(), "echo why >&2; exit 7", "", none); !errors.As(err, &e) || e.Code != 7 || string(e.Result) != "why\n" {
			t.Errorf("err = %v", err)
		}
	})
	t.Run("a cancel", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
		defer cancel()
		t0 := time.Now()
		if _, err := run(ctx, "trap '' TERM INT; while :; do :; done", "", none); !errors.Is(err, context.DeadlineExceeded) || time.Since(t0) > 12*time.Second {
			t.Errorf("err = %v after %s", err, time.Since(t0))
		}
	})
	t.Run("a cancel while it boots", func(t *testing.T) {
		for _, after := range []time.Duration{20 * time.Millisecond, 150 * time.Millisecond, 400 * time.Millisecond} {
			ctx, cancel := context.WithTimeout(context.Background(), after)
			t0 := time.Now()
			_, err := run(ctx, "sleep 60", "", none)
			cancel()
			if !errors.Is(err, context.DeadlineExceeded) || time.Since(t0) > buildVMLetGo+2*time.Second {
				t.Errorf("after %s: err = %v in %s", after, err, time.Since(t0))
			}
		}
	})
	t.Run("a result longer than the guest keeps", func(t *testing.T) {
		if _, err := run(context.Background(), "head -c 307200 /dev/zero | tr '\\0' x >&2", "", none); err == nil || !strings.Contains(err.Error(), "result is") {
			t.Errorf("err = %v", err)
		}
	})
	t.Run("a guest that powers off", func(t *testing.T) {
		if _, err := run(context.Background(), "echo 1 > /proc/sys/kernel/sysrq; echo o > /proc/sysrq-trigger; sleep 60", "", none); !errors.Is(err, errBuildVMDied) {
			t.Errorf("err = %v", err)
		}
	})
}

// An agent that is killed in the middle of a build leaves its VM running. The next
// one ends it, all of it, before it counts the addresses in use.
func TestBuildVME2ELeftByAnEarlierAgent(t *testing.T) {
	if os.Getenv("PT_BUILD_VM_E2E_AGENT") == "1" { // the earlier agent
		buildVMHost(t)
		_ = runBuildVM(context.Background(), buildVMJob{
			RootDiskGb: 20,
			Disks:      func(context.Context, string) error { return nil },
			Cmd:        []string{"sh", "-c", "echo building; sleep 600"},
			Log:        func(b []byte) { _, _ = os.Stdout.Write(b) },
		})
		return
	}
	buildVMHost(t)
	earlier := exec.Command(os.Args[0], "-test.run=^TestBuildVME2ELeftByAnEarlierAgent$")
	earlier.Env = append(os.Environ(), "PT_BUILD_VM_E2E_AGENT=1")
	out, err := earlier.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := earlier.Start(); err != nil {
		t.Fatal(err)
	}
	for sc := bufio.NewScanner(out); !strings.HasSuffix(sc.Text(), "building"); {
		if !sc.Scan() {
			t.Fatal("the earlier agent's build did not start")
		}
	}
	_ = earlier.Process.Kill()
	_ = earlier.Wait()
	jails, _ := filepath.Glob(filepath.Join(dataRoot, "vms", buildVMPrefix+"*"))
	if len(jails) != 1 || vmPid(filepath.Base(jails[0])) == 0 {
		t.Fatalf("the kill took the VM too, nothing to test: %v", jails)
	}
	sandbox := filepath.Join(dataRoot, "vms", "sbx_not_a_build")
	if err := os.MkdirAll(sandbox, 0o700); err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(sandbox)

	t0 := time.Now()
	<-endLeftBuildVMs()
	reserveIPsFromLiveCH()
	t.Logf("ended in %s", time.Since(t0).Round(time.Millisecond))
	if _, err := os.Stat(sandbox); err != nil {
		t.Error("it took a sandbox's jail with it")
	} // the rest is buildVMHost's to check
}
