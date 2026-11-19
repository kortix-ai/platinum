package main

import (
	"bytes"
	"fmt"
	"net"
	"os"
	"os/exec"
	"reflect"
	"strings"
	"testing"

	"github.com/google/nftables"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/l2iso"
)

func TestNativeBindingKeys(t *testing.T) {
	tap := "123456789012345"
	adds := []tapBindingAdd{{l2iso.SetTapIP, "10.42.1.2"}, {l2iso.SetTapMAC, "02:42:00:00:01:02"}, {l2iso.SetTapIP6, "fd11:17ec:184c::12"}, {l2iso.SetTapIP, "10.42.1.3"}}
	gs, err := nativeBindingGroups(tap, adds)
	if err != nil {
		t.Fatal(err)
	}
	if len(gs) != 3 || len(gs[0].elems) != 2 {
		t.Fatalf("groups: %+v", gs)
	}
	vals := [][]byte{net.ParseIP(adds[0].val).To4(), {2, 66, 0, 0, 1, 2, 0, 0}, net.ParseIP(adds[2].val).To16()}
	for i, g := range gs {
		want := append(append([]byte(tap), 0), vals[i]...)
		if !bytes.Equal(g.elems[0].Key, want) {
			t.Fatalf("%s key=%x want=%x", g.name, g.elems[0].Key, want)
		}
	}
	for _, tap := range []string{"", "1234567890123456", "bad\x00tap"} {
		if _, err := nativeBindingGroups(tap, adds); err == nil {
			t.Fatalf("accepted tap %q", tap)
		}
	}
	for _, a := range []tapBindingAdd{{l2iso.SetTapIP, "::1"}, {l2iso.SetTapIP, "bad"}, {l2iso.SetTapMAC, "01:02:03:04:05:06:07:08"}, {l2iso.SetTapIP6, "10.42.1.1"}, {"peer_pairs", "10.42.1.1"}} {
		if _, err := nativeBindingGroups("pt-tap-1", []tapBindingAdd{a}); err == nil {
			t.Fatalf("accepted %+v", a)
		}
	}
}

func TestNativeBindingSchema(t *testing.T) {
	gs, _ := nativeBindingGroups("pt-tap-1", []tapBindingAdd{{l2iso.SetTapIP, "10.42.1.2"}})
	table := &nftables.Table{Family: nftables.TableFamilyBridge, Name: l2iso.BridgeTable}
	good := nftables.Set{Table: table, Name: gs[0].name, KeyType: gs[0].typ}
	if !bindingSchemaOK(&good, table, gs[0]) {
		t.Fatal("valid schema rejected")
	}
	for _, field := range []string{"Anonymous", "Constant", "Interval", "AutoMerge", "IsMap", "HasTimeout", "Dynamic"} {
		bad := good
		reflect.ValueOf(&bad).Elem().FieldByName(field).SetBool(true)
		if bindingSchemaOK(&bad, table, gs[0]) {
			t.Fatalf("accepted %s", field)
		}
	}
	bad := good
	bad.KeyType = nftables.TypeIP6Addr
	if bindingSchemaOK(&bad, table, gs[0]) {
		t.Fatal("wrong type accepted")
	}
	bad = good
	bad.Name = "peer_pairs"
	if bindingSchemaOK(&bad, table, gs[0]) {
		t.Fatal("peer set accepted")
	}
}

func TestNativeBindingFallbackOrder(t *testing.T) {
	r := newRecorder()
	r.install(t)
	var seen []tapBindingAdd
	tryNativeTapBindings = func(tap string, adds []tapBindingAdd) error {
		seen = append(seen, adds...)
		return fmt.Errorf("ambiguous ACK")
	}
	addTapBindings("pt-tap-1", l2iso.Binding{IP: "10.42.1.2", MAC: "02:42:00:00:01:02"})
	if len(seen) != 3 || len(r.scripts) != 1 || len(r.cmds) != 0 {
		t.Fatalf("native/script/individual=%d/%d/%d", len(seen), len(r.scripts), len(r.cmds))
	}
	r.scripts = nil
	r.addBatchErr = fmt.Errorf("script rejected")
	addTapBindings("pt-tap-1", l2iso.Binding{IP: "10.42.1.2", MAC: "02:42:00:00:01:02"})
	if len(r.scripts) != 1 || len(r.cmds) != 3 {
		t.Fatalf("fallback=%d/%d", len(r.scripts), len(r.cmds))
	}
	r.scripts = nil
	r.cmds = nil
	tryNativeTapBindings = func(string, []tapBindingAdd) error { return nil }
	addTapBindings("pt-tap-1", l2iso.Binding{IP: "10.42.1.2"})
	if len(r.scripts) != 0 || len(r.cmds) != 0 {
		t.Fatal("successful native path fell through")
	}
}

// Kernel tests ONLY run in a child with a fresh user+network namespace. Never
// create fixtures in the test runner's host namespace, even when run as root.
func TestNativeBindingKernel(t *testing.T) {
	if os.Getenv("PT_NATIVE_BIND_NETNS") == "child" {
		t.Fatal("unexpected nested parent")
	}
	if _, err := exec.LookPath("nft"); err != nil {
		t.Skip("nft unavailable")
	}
	if out, err := exec.Command("unshare", "-Urn", "true").CombinedOutput(); err != nil {
		t.Skipf("user netns unavailable: %s", out)
	}
	parent, err := os.Readlink("/proc/self/ns/net")
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("unshare", "-Urn", os.Args[0], "-test.run=^TestNativeBindingKernelChild$", "-test.v")
	cmd.Env = append(os.Environ(), "PT_NATIVE_BIND_NETNS=child", "PT_NATIVE_BIND_PARENT_NS="+parent)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("kernel fixture: %v\n%s", err, out)
	}
	t.Log(string(out))
}

func TestNativeBindingKernelChild(t *testing.T) {
	if os.Getenv("PT_NATIVE_BIND_NETNS") != "child" {
		t.Skip("isolated child only")
	}
	ns, err := os.Readlink("/proc/self/ns/net")
	if err != nil || ns == os.Getenv("PT_NATIVE_BIND_PARENT_NS") || os.Getenv("PT_NATIVE_BIND_PARENT_NS") == "" {
		t.Fatal("not isolated")
	}
	nft := func(script string) string {
		t.Helper()
		cmd := exec.Command("nft", "-f", "-")
		cmd.Stdin = strings.NewReader(script)
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("nft: %v %s", err, out)
		}
		return string(out)
	}
	nft("add table bridge pt_l2_v1\nadd set bridge pt_l2_v1 tap_ip { type ifname . ipv4_addr; }\nadd set bridge pt_l2_v1 tap_mac { type ifname . ether_addr; }\nadd set bridge pt_l2_v1 tap_ip6 { type ifname . ipv6_addr; }\n")
	adds := []tapBindingAdd{{l2iso.SetTapIP, "10.42.1.2"}, {l2iso.SetTapMAC, "02:42:00:00:01:02"}, {l2iso.SetTapIP6, "fd11:17ec:184c::12"}}
	// Identical replay and a duplicate within one batch must be idempotent.
	for _, batch := range [][]tapBindingAdd{adds, adds, append(append([]tapBindingAdd{}, adds...), adds...)} {
		if err := addTapBindingsNative("pt-tap-1", batch); err != nil {
			t.Fatal(err)
		}
	}
	out := nft("list table bridge pt_l2_v1\n")
	for _, s := range []string{"10.42.1.2", "02:42:00:00:01:02", "fd11:17ec:184c::12"} {
		if !strings.Contains(out, s) {
			t.Fatalf("missing %s: %s", s, out)
		}
	}
	// Genuine commit-time missing-set failure rolls back earlier additions.
	c, err := newBindingConn()
	if err != nil {
		t.Fatal(err)
	}
	defer c.CloseLasting()
	table := &nftables.Table{Name: l2iso.BridgeTable, Family: nftables.TableFamilyBridge}
	gs, _ := nativeBindingGroups("pt-tap-2", adds)
	for i, g := range gs {
		s, err := c.GetSetByName(table, g.name)
		if err != nil {
			t.Fatal(err)
		}
		if i == 2 {
			s.Name = "missing_set"
			s.ID = 0
		}
		if err := c.SetAddElements(s, g.elems); err != nil {
			t.Fatal(err)
		}
	}
	if err := c.Flush(); err == nil {
		t.Fatal("invalid transaction succeeded")
	}
	if out := nft("list table bridge pt_l2_v1\n"); strings.Contains(out, "pt-tap-2") {
		t.Fatalf("partial commit: %s", out)
	}
	// Wrong live schema: reject before writing any of the other groups.
	nft("delete set bridge pt_l2_v1 tap_mac\nadd set bridge pt_l2_v1 tap_mac { type ipv6_addr; }\n")
	if err := addTapBindingsNative("pt-tap-3", adds); err == nil {
		t.Fatal("schema accepted")
	}
	if out := nft("list table bridge pt_l2_v1\n"); strings.Contains(out, "pt-tap-3") {
		t.Fatalf("partial schema write: %s", out)
	}
}
