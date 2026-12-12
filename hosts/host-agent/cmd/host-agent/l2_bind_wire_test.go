package main

import (
	"encoding/binary"
	"io"
	"os"
	"strings"
	"syscall"
	"testing"

	"github.com/google/nftables"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/l2iso"
	"github.com/mdlayher/netlink"
	"golang.org/x/sys/unix"
)

// Use the real library connection and serializer, injecting wire errors.
func TestNativeBindingTransportFailures(t *testing.T) {
	for _, fail := range []string{"connect", "lookup", "malformed", "flush", "timeout"} {
		t.Run(fail, func(t *testing.T) {
			r := newRecorder()
			r.install(t)
			old := newBindingConn
			t.Cleanup(func() { newBindingConn = old })
			reads, writes := 0, 0
			newBindingConn = func() (*nftables.Conn, error) {
				if fail == "connect" {
					return nil, syscall.EPERM
				}
				return nftables.New(nftables.AsLasting(), nftables.WithTestDial(func(req []netlink.Message) ([]netlink.Message, error) {
					if len(req) == 0 {
						return nil, io.EOF
					}
					if len(req) > 1 {
						if req[0].Header.Type != unix.NFNL_MSG_BATCH_BEGIN || req[len(req)-1].Header.Type != unix.NFNL_MSG_BATCH_END {
							t.Fatal("not atomic")
						}
						for _, m := range req[1 : len(req)-1] {
							if uint16(m.Header.Type) != (unix.NFNL_SUBSYS_NFTABLES<<8)|unix.NFT_MSG_NEWSETELEM {
								t.Fatalf("unexpected write %v", m.Header.Type)
							}
							if m.Header.Flags&netlink.Excl != 0 {
								t.Fatal("non-idempotent insert")
							}
							attrs, err := netlink.UnmarshalAttributes(m.Data[4:])
							if err != nil {
								t.Fatal(err)
							}
							var table, set string
							for _, a := range attrs {
								switch a.Type {
								case unix.NFTA_SET_ELEM_LIST_TABLE:
									table = strings.TrimRight(string(a.Data), "\x00")
								case unix.NFTA_SET_ELEM_LIST_SET:
									set = strings.TrimRight(string(a.Data), "\x00")
								}
							}
							if table != l2iso.BridgeTable || (set != l2iso.SetTapIP && set != l2iso.SetTapMAC && set != l2iso.SetTapIP6) {
								t.Fatalf("unauthorized write %s/%s", table, set)
							}
							writes++
						}
						if fail == "timeout" {
							return nil, os.ErrDeadlineExceeded
						}
						return nil, syscall.EPERM
					}
					reads++
					m := req[0]
					if uint16(m.Header.Type) != (unix.NFNL_SUBSYS_NFTABLES<<8)|unix.NFT_MSG_GETSET {
						t.Fatal("unexpected read")
					}
					if fail == "lookup" && reads == 2 {
						return nil, syscall.ENOENT
					}
					if fail == "malformed" {
						m.Header.Type = netlink.HeaderType((unix.NFNL_SUBSYS_NFTABLES << 8) | unix.NFT_MSG_NEWSET)
						m.Data = []byte{7, 0, 0, 0, 1}
						return []netlink.Message{m}, nil
					}
					attrs, err := netlink.UnmarshalAttributes(m.Data[4:])
					if err != nil {
						t.Fatal(err)
					}
					var name string
					for _, a := range attrs {
						if a.Type == unix.NFTA_SET_NAME {
							name = strings.TrimRight(string(a.Data), "\x00")
						}
					}
					ty := nftables.TypeIPAddr
					switch name {
					case l2iso.SetTapIP:
					case l2iso.SetTapMAC:
						ty = nftables.TypeEtherAddr
					case l2iso.SetTapIP6:
						ty = nftables.TypeIP6Addr
					default:
						t.Fatalf("unexpected lookup %s", name)
					}
					concat, _ := nftables.ConcatSetType(nftables.TypeIFName, ty)
					u32 := func(n uint32) []byte { b := make([]byte, 4); binary.BigEndian.PutUint32(b, n); return b }
					data, err := netlink.MarshalAttributes([]netlink.Attribute{{Type: unix.NFTA_SET_NAME, Data: []byte(name + "\x00")}, {Type: unix.NFTA_SET_KEY_TYPE, Data: u32(concat.GetNFTMagic())}, {Type: unix.NFTA_SET_KEY_LEN, Data: u32(concat.Bytes)}})
					if err != nil {
						t.Fatal(err)
					}
					m.Header.Type = netlink.HeaderType((unix.NFNL_SUBSYS_NFTABLES << 8) | unix.NFT_MSG_NEWSET)
					m.Header.Flags = 0
					m.Data = append([]byte{7, 0, 0, 0}, data...)
					return []netlink.Message{m}, nil
				}))
			}
			tryNativeTapBindings = addTapBindingsNative
			addTapBindings("pt-tap-1", l2iso.Binding{IP: "10.42.1.2", MAC: "02:42:00:00:01:02"})
			if len(r.scripts) != 1 || len(r.cmds) != 0 {
				t.Fatalf("fallback script=%d individual=%d", len(r.scripts), len(r.cmds))
			}
			want := 0
			if fail == "flush" || fail == "timeout" {
				want = 3
			}
			if writes != want {
				t.Fatalf("writes=%d want%d", writes, want)
			}
		})
	}
}
