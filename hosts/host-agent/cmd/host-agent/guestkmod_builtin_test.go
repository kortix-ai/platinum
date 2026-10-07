package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The Platinum guest kernel (infra/kernel) builds vsock and virtiofs in, so its
// staged modules dir lists them in modules.builtin and ships no .ko for them.
// The completeness checks must accept that, and still reject a tree that has
// neither the .ko nor the built-in entry.

func writeModTree(t *testing.T, builtin []string, kos []string, dep string) string {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "6.8.12-88-platinum")
	if err := os.MkdirAll(filepath.Join(dir, "kernel"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "modules.builtin"), []byte(strings.Join(builtin, "\n")+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, ko := range kos {
		p := filepath.Join(dir, "kernel", ko)
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("ko"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(dir, "modules.dep"), []byte(dep), 0o644); err != nil {
		t.Fatal(err)
	}
	return dir
}

func TestCanonicalModsCompleteAcceptsBuiltins(t *testing.T) {
	dir := writeModTree(t, []string{
		"kernel/net/vmw_vsock/vsock.ko",
		"kernel/net/vmw_vsock/vmw_vsock_virtio_transport_common.ko",
		"kernel/net/vmw_vsock/vmw_vsock_virtio_transport.ko",
		"kernel/fs/fuse/virtiofs.ko",
	}, nil, "")
	if !canonicalModsComplete(dir) {
		t.Fatal("a tree with every required module built in must count as complete")
	}
}

func TestCanonicalModsCompleteMixedBuiltinAndModule(t *testing.T) {
	dir := writeModTree(t,
		[]string{"kernel/net/vmw_vsock/vsock.ko", "kernel/net/vmw_vsock/vmw_vsock_virtio_transport_common.ko", "kernel/net/vmw_vsock/vmw_vsock_virtio_transport.ko"},
		[]string{"fs/fuse/virtiofs.ko.zst"},
		"kernel/fs/fuse/virtiofs.ko.zst:\n")
	if !canonicalModsComplete(dir) {
		t.Fatal("built-in vsock plus a loadable virtiofs must count as complete")
	}
}

func TestCanonicalModsCompleteRejectsMissingModule(t *testing.T) {
	dir := writeModTree(t,
		[]string{"kernel/net/vmw_vsock/vsock.ko", "kernel/net/vmw_vsock/vmw_vsock_virtio_transport_common.ko"},
		nil, "")
	if canonicalModsComplete(dir) {
		t.Fatal("a tree without the vsock transport (neither .ko nor built in) must not count as complete")
	}
}

func TestBuiltinModMatchesWholeName(t *testing.T) {
	dir := writeModTree(t, []string{"kernel/net/vmw_vsock/vmw_vsock_virtio_transport.ko"}, nil, "")
	if builtinMod(dir, "vsock") {
		t.Fatal(`"vsock" must not match vmw_vsock_virtio_transport.ko`)
	}
	if !builtinMod(dir, "vmw_vsock_virtio_transport") {
		t.Fatal("exact module name must match")
	}
}

func TestGuestSysctlArgs(t *testing.T) {
	for _, want := range []string{
		"sysctl.fs.inotify.max_user_watches=524288",
		"sysctl.fs.inotify.max_user_instances=8192",
		"sysctl.vm.max_map_count=1048576",
		"sysctl.kernel.pid_max=4194304",
	} {
		if !strings.Contains(guestSysctlArgs, " "+want) {
			t.Fatalf("guestSysctlArgs lacks %q: %q", want, guestSysctlArgs)
		}
	}
}
