package main

import (
	"encoding/binary"
	"errors"
	"os"
	"os/exec"
	"strings"
	"testing"

	"github.com/mdlayher/netlink"
	"golang.org/x/sys/unix"
)

func meterNativeFixture() *meterBinding {
	return &meterBinding{sandboxID: "sbx_native", epoch: "0011aabb", counter: "eg_sbx_native_0011aabb", ip4: "10.42.7.7", ip6: "fd11:17ec:184c::a2a:707"}
}

type meterFakeNL struct {
	msgs    []netlink.Message
	replies []netlink.Message
	err     error
	closed  bool
	mode    string
}

func (c *meterFakeNL) SendMessages(ms []netlink.Message) ([]netlink.Message, error) {
	c.msgs = ms
	for i := range ms {
		ms[i].Header.Sequence = uint32(i + 1)
		if ms[i].Header.Flags&netlink.Acknowledge != 0 {
			c.replies = append(c.replies, netlink.Message{Header: netlink.Header{Type: netlink.Error, Sequence: uint32(i + 1)}, Data: make([]byte, 4)})
		}
	}
	if c.mode == "wrong" {
		c.replies[0].Header.Sequence = 999
	}
	if c.mode == "duplicate" {
		c.replies[1] = c.replies[0]
	}
	if c.mode == "empty" {
		c.replies = nil
	}
	return ms, nil
}
func (c *meterFakeNL) Execute(req netlink.Message) ([]netlink.Message, error) {
	as, _ := netlink.UnmarshalAttributes(req.Data[4:])
	name := as[1].Data
	typ, n := uint32(7), uint32(4)
	if string(name) == "m6\x00" {
		typ, n = 8, 16
	}
	attrs, _ := meterAttrs(meterAttrString(unix.NFTA_SET_TABLE, meterTable), netlink.Attribute{Type: unix.NFTA_SET_NAME, Data: name}, netlink.Attribute{Type: unix.NFTA_SET_KEY_TYPE, Data: meterBE32(typ)}, netlink.Attribute{Type: unix.NFTA_SET_KEY_LEN, Data: meterBE32(n)}, netlink.Attribute{Type: unix.NFTA_SET_FLAGS, Data: meterBE32(unix.NFT_SET_OBJECT)}, netlink.Attribute{Type: unix.NFTA_SET_OBJ_TYPE, Data: meterBE32(unix.NFT_OBJECT_COUNTER)})
	return []netlink.Message{{Data: append([]byte{unix.NFPROTO_INET, 0, 0, 0}, attrs...)}}, nil
}
func (c *meterFakeNL) Receive() ([]netlink.Message, error) {
	r := c.replies
	c.replies = nil
	return r, c.err
}
func (c *meterFakeNL) Close() error { c.closed = true; return nil }

func TestMeterNativeACKAndFallback(t *testing.T) {
	oldOpen, oldTry, oldNft := openMeterNetlink, tryNativeMeterBind, meterNft
	defer func() { openMeterNetlink, tryNativeMeterBind, meterNft = oldOpen, oldTry, oldNft }()
	for _, mode := range []string{"ok", "wrong", "duplicate", "empty", "timeout"} {
		t.Run(mode, func(t *testing.T) {
			c := &meterFakeNL{mode: mode}
			if mode == "timeout" {
				c.err = errors.New("deadline")
			}
			openMeterNetlink = func() (meterNetlink, error) { return c, nil }
			err := bindMeterNative(meterNativeFixture())
			if (err == nil) != (mode == "ok") || !c.closed {
				t.Fatalf("mode=%s err=%v close=%v", mode, err, c.closed)
			}
		})
	}
	calls := 0
	meterNft = func(s string, args ...string) ([]byte, error) {
		calls++
		if s != "script\n" {
			t.Fatalf("script %q", s)
		}
		return []byte("fallback"), nil
	}
	tryNativeMeterBind = func(*meterBinding) error { return nil }
	if _, err := meterBindTransaction(meterNativeFixture(), "script\n"); err != nil || calls != 0 {
		t.Fatal("successful native used CLI")
	}
	tryNativeMeterBind = func(*meterBinding) error { return errors.New("ambiguous ACK") }
	if _, err := meterBindTransaction(meterNativeFixture(), "script\n"); err != nil || calls != 1 {
		t.Fatal("native failure did not use CLI")
	}
}

func TestMeterNativeEncoding(t *testing.T) {
	b := meterNativeFixture()
	ms, err := meterBindMessages(b)
	if err != nil || len(ms) != 5 {
		t.Fatalf("%v %d", err, len(ms))
	}
	if ms[0].Header.Type != unix.NFNL_MSG_BATCH_BEGIN || ms[4].Header.Type != unix.NFNL_MSG_BATCH_END {
		t.Fatal("not atomic")
	}
	attrs, err := netlink.UnmarshalAttributes(ms[2].Data[4:])
	if err != nil {
		t.Fatal(err)
	}
	if string(attrs[0].Data) != "pt_meter\x00" || string(attrs[1].Data) != "m4\x00" {
		t.Fatalf("wrong map: %+v", attrs)
	}
	elems, _ := netlink.UnmarshalAttributes(attrs[2].Data)
	elem, _ := netlink.UnmarshalAttributes(elems[0].Data)
	key, _ := netlink.UnmarshalAttributes(elem[0].Data)
	if binary.BigEndian.Uint32(key[0].Data) != 0x0a2a0707 || elem[1].Type != unix.NFTA_SET_ELEM_OBJREF || string(elem[1].Data) != b.counter+"\x00" {
		t.Fatalf("wrong key/object: %+v", elem)
	}
	b.ip6 = ""
	ms, err = meterBindMessages(b)
	if err != nil || len(ms) != 4 {
		t.Fatal("IPv4-only")
	}
	for _, bad := range []*meterBinding{{}, {counter: b.counter, sandboxID: b.sandboxID, epoch: b.epoch, ip4: "bad"}, {counter: b.counter, sandboxID: b.sandboxID, epoch: b.epoch, ip4: b.ip4, ip6: "10.0.0.1"}} {
		if _, err := meterBindMessages(bad); err == nil {
			t.Fatal("accepted invalid identity/IP")
		}
	}
}

func TestMeterNativeKernel(t *testing.T) {
	if os.Getenv("PT_METER_NATIVE_CHILD") == "1" {
		t.Fatal("nested fixture")
	}
	if _, err := exec.LookPath("nft"); err != nil {
		t.Skip("nft unavailable")
	}
	if out, err := exec.Command("unshare", "-Urn", "true").CombinedOutput(); err != nil {
		t.Skipf("netns unavailable: %s", out)
	}
	parent, _ := os.Readlink("/proc/self/ns/net")
	cmd := exec.Command("unshare", "-Urn", os.Args[0], "-test.run=^TestMeterNativeKernelChild$", "-test.v")
	cmd.Env = append(os.Environ(), "PT_METER_NATIVE_CHILD=1", "PT_METER_NATIVE_PARENT="+parent)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("%v\n%s", err, out)
	} else {
		t.Log(string(out))
	}
}

func TestMeterNativeKernelChild(t *testing.T) {
	if os.Getenv("PT_METER_NATIVE_CHILD") != "1" {
		t.Skip("isolated only")
	}
	ns, _ := os.Readlink("/proc/self/ns/net")
	if ns == os.Getenv("PT_METER_NATIVE_PARENT") || os.Getenv("PT_METER_NATIVE_PARENT") == "" {
		t.Fatal("not isolated")
	}
	dataRoot = t.TempDir()
	if _, err := ensureMeterTable(); err != nil {
		t.Fatal(err)
	}
	b := meterNativeFixture()
	if err := bindMeterNative(b); err != nil {
		t.Fatal(err)
	}
	st, err := listMeterState()
	if err != nil || st.m4[b.ip4] != b.counter || st.m6[b.ip6] != b.counter {
		t.Fatalf("state %+v %v", st, err)
	}
	// Replaying an acknowledged/ambiguous transaction must not reset bytes.
	script := "delete element inet pt_meter m4 { " + b.ip4 + " }\ndelete element inet pt_meter m6 { " + b.ip6 + " }\ndelete counter inet pt_meter " + b.counter + "\nadd counter inet pt_meter " + b.counter + " { packets 7 bytes 123; }\nadd element inet pt_meter m4 { " + b.ip4 + " : \"" + b.counter + "\" }\nadd element inet pt_meter m6 { " + b.ip6 + " : \"" + b.counter + "\" }\n"
	if out, err := meterNft(script, "-f", "-"); err != nil {
		t.Fatalf("seed nonzero fixture: %s %v", out, err)
	}
	if err := bindMeterNative(b); err != nil {
		t.Fatalf("replay: %v", err)
	}
	if n, ok := readMeterCounter(b.counter); !ok || n != 123 {
		t.Fatalf("counter reset: %d %v", n, ok)
	}
	// Conflicting address: entire NEWOBJ+m4+m6 batch must roll back.
	bad := *b
	bad.sandboxID = "sbx_other"
	bad.counter = "eg_sbx_other_0011aabb"
	if err := bindMeterNative(&bad); err == nil {
		t.Fatal("conflict accepted")
	}
	st, err = listMeterState()
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := st.counters[bad.counter]; ok || st.m4[b.ip4] != b.counter {
		t.Fatalf("partial transaction: %+v", st)
	}
	// Wrong last-map schema likewise must roll back the counter and IPv4.
	meterNft("delete element inet pt_meter m6 { "+b.ip6+" }\ndelete map inet pt_meter m6\nadd map inet pt_meter m6 { type ipv6_addr : mark; }\n", "-f", "-")
	bad.ip4 = "10.42.7.8"
	if err := bindMeterNative(&bad); err == nil {
		t.Fatal("wrong schema accepted")
	}
	out, err := meterNft("", "-j", "list", "table", "inet", meterTable)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(out), bad.counter) || strings.Contains(string(out), bad.ip4) {
		t.Fatalf("partial wrong-schema transaction: %s", out)
	}
	// Full bind path falls back unchanged and keeps steal/retry ownership rules.
	meterNft("delete map inet pt_meter m6\nadd map inet pt_meter m6 { type ipv6_addr : counter; }\n", "-f", "-")
	meterBindTap("sbx_steal", "pt-tap-new", b.ip4)
	nb := meter.byTap["pt-tap-new"]
	st, err = listMeterState()
	if nb == nil || err != nil || st.m4[b.ip4] != nb.counter || st.m6[nb.ip6] != nb.counter {
		t.Fatalf("fallback steal: %+v %v", st, err)
	}
	meterReleaseTap("pt-tap-new")
	st, err = listMeterState()
	if err != nil || st.m4[b.ip4] != "" {
		t.Fatalf("release: %+v %v", st, err)
	}
}
