package main

import (
	"bytes"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

// A host tree and a template tree shaped like the real ones: the template
// carries the full index but only its own .ko files.
func modprobeTrees(t *testing.T) (template, shared string) {
	t.Helper()
	root := t.TempDir()
	template, shared = filepath.Join(root, "template"), filepath.Join(root, "shared")
	dep := strings.Join([]string{
		"kernel/net/bridge/br_netfilter.ko.zst: kernel/net/bridge/bridge.ko.zst kernel/net/802/stp.ko.zst kernel/net/llc/llc.ko.zst",
		"kernel/net/bridge/bridge.ko.zst: kernel/net/802/stp.ko.zst kernel/net/llc/llc.ko.zst",
		"kernel/net/802/stp.ko.zst: kernel/net/llc/llc.ko.zst",
		"kernel/net/llc/llc.ko.zst:",
		"kernel/fs/overlayfs/overlay.ko.zst:",
		"kernel/net/rds/rds.ko.zst:",
		"kernel/net/netfilter/nf_tables.ko.zst: kernel/net/netfilter/nfnetlink.ko.zst",
		"kernel/net/netfilter/nfnetlink.ko.zst:",
		"",
	}, "\n")
	alias := "# Aliases extracted from modules themselves.\nalias fs-overlay overlay\nalias rtnl-link-bridge bridge\nalias net-pf-21 rds\nalias nfnetlink-subsys-10 nf_tables\nalias crypto-sha256 sha256_generic\n"
	for _, dir := range []string{template, shared} {
		mustWrite(t, filepath.Join(dir, "modules.dep"), dep)
		mustWrite(t, filepath.Join(dir, "modules.alias"), alias)
		mustWrite(t, filepath.Join(dir, "modules.builtin"), "kernel/fs/ext4/ext4.ko\nkernel/crypto/sha256_generic.ko\n")
	}
	for _, line := range strings.Split(dep, "\n") {
		if p, _, ok := strings.Cut(line, ":"); ok {
			mustWrite(t, filepath.Join(shared, p), "")
		}
	}
	// The template's own module, plain, beside an index that names .ko.zst.
	mustWrite(t, filepath.Join(template, "kernel/net/llc/llc.ko"), "")
	return template, shared
}

func mustWrite(t *testing.T, p, s string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(s), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestModprobe(t *testing.T) {
	template, shared := modprobeTrees(t)
	rel := func(p string) string { r, _ := filepath.Rel(filepath.Dir(shared), p); return r }
	for _, tc := range []struct {
		name  string
		args  []string
		rc    int
		loads []string
	}{
		{"kernel request for an alias", []string{"-q", "--", "fs-overlay"}, 0,
			[]string{"shared/kernel/fs/overlayfs/overlay.ko.zst"}},
		{"dependencies load right to left, from the tree that holds them", []string{"br_netfilter"}, 0,
			[]string{"shared/kernel/net/llc/llc.ko.zst", "shared/kernel/net/802/stp.ko.zst", "shared/kernel/net/bridge/bridge.ko.zst", "shared/kernel/net/bridge/br_netfilter.ko.zst"}},
		{"dockerd's -va loads every name", []string{"-va", "bridge", "nf-tables"}, 0,
			[]string{"shared/kernel/net/llc/llc.ko.zst", "shared/kernel/net/802/stp.ko.zst", "shared/kernel/net/bridge/bridge.ko.zst", "shared/kernel/net/netfilter/nfnetlink.ko.zst", "shared/kernel/net/netfilter/nf_tables.ko.zst"}},
		{"iptables puts -q after the name", []string{"nfnetlink-subsys-10", "-q"}, 0,
			[]string{"shared/kernel/net/netfilter/nfnetlink.ko.zst", "shared/kernel/net/netfilter/nf_tables.ko.zst"}},
		{"words after the name are its parameters", []string{"overlay", "redirect_dir=on"}, 0,
			[]string{"shared/kernel/fs/overlayfs/overlay.ko.zst redirect_dir=on"}},
		{"a built-in module is already loaded", []string{"ext4"}, 0, nil},
		{"an alias of a built-in module is already loaded", []string{"crypto-sha256"}, 0, nil},
		{"an alias never pulls in a rare protocol", []string{"-q", "--", "net-pf-21"}, 1, nil},
		{"a rare protocol still loads by name", []string{"rds"}, 0,
			[]string{"shared/kernel/net/rds/rds.ko.zst"}},
		// mount -t x/rds asks the kernel for "fs-x/rds".
		{"a requested name is not a path", []string{"-q", "--", "fs-x/rds"}, 1, nil},
		{"a requested name ends at its first dot", []string{"rds.x"}, 0,
			[]string{"shared/kernel/net/rds/rds.ko.zst"}},
		{"an unknown name fails", []string{"-q", "--", "fs-nosuchfs"}, 1, nil},
		{"removal is refused", []string{"-r", "overlay"}, 1, nil},
		{"a query option is refused", []string{"--show-depends", "overlay"}, 1, nil},
		{"no name fails", []string{"-q"}, 1, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var loads []string
			load := func(p, params string) error {
				loads = append(loads, strings.TrimSpace(rel(p)+" "+params))
				return nil
			}
			var stderr bytes.Buffer
			if rc := runModprobe(tc.args, []string{template, shared}, load, &stderr); rc != tc.rc {
				t.Fatalf("rc = %d, want %d (stderr %q)", rc, tc.rc, stderr.String())
			}
			if !reflect.DeepEqual(loads, tc.loads) {
				t.Fatalf("loaded %q, want %q", loads, tc.loads)
			}
		})
	}
}

// A module the template holds itself (a GPU driver, a DKMS build) wins over the
// host tree; the template's index has to name the file it holds.
func TestModprobePrefersTheTemplatesOwnModule(t *testing.T) {
	template, shared := modprobeTrees(t)
	mustWrite(t, filepath.Join(template, "modules.dep"), "kernel/net/llc/llc.ko:\n")
	var loads []string
	load := func(p, _ string) error { loads = append(loads, p); return nil }
	if rc := runModprobe([]string{"llc"}, []string{template, shared}, load, &bytes.Buffer{}); rc != 0 {
		t.Fatalf("rc = %d", rc)
	}
	if want := []string{filepath.Join(template, "kernel/net/llc/llc.ko")}; !reflect.DeepEqual(loads, want) {
		t.Fatalf("loaded %q, want %q", loads, want)
	}
}

// Without the host's disk, a name only the host tree holds fails cleanly.
func TestModprobeWithoutTheModuleDisk(t *testing.T) {
	template, _ := modprobeTrees(t)
	load := func(string, string) error { t.Fatal("nothing may load"); return nil }
	if rc := runModprobe([]string{"-q", "--", "fs-overlay"}, []string{template, filepath.Join(t.TempDir(), "absent")}, load, &bytes.Buffer{}); rc != 1 {
		t.Fatalf("rc = %d, want 1", rc)
	}
}

// The template's own tree is the upper layer, so its files win and writes
// (depmod, dpkg) land on the root disk; a read-only root still shows both.
func TestModuleOverlayKeepsTheTemplateTreeOnTop(t *testing.T) {
	dir, work := "/lib/modules/6.8.0-88-generic", "/lib/modules/.pt-kmod-work"
	if got, want := moduleOverlayOpts(dir, work, false), "lowerdir=/lib/modules/.pt-kmod,upperdir="+dir+",workdir="+work; got != want {
		t.Errorf("rw opts = %q, want %q", got, want)
	}
	if got, want := moduleOverlayOpts(dir, work, true), "lowerdir="+dir+":/lib/modules/.pt-kmod"; got != want {
		t.Errorf("ro opts = %q, want %q", got, want)
	}
}
