package main

import (
	"errors"
	"os"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
	"github.com/mdlayher/netlink"
	"github.com/mdlayher/netlink/nltest"
	"golang.org/x/sys/unix"
)

func TestEgressAbsenceProbeWireAndConservativeErrors(t *testing.T) {
	for _, tc := range []struct {
		name   string
		err    error
		absent bool
	}{
		{"absent", unix.ENOENT, true},
		{"present", nil, false},
		{"permission", unix.EPERM, false},
		{"timeout", os.ErrDeadlineExceeded, false},
		{"interrupted", unix.EINTR, false},
		{"unknown", errors.New("bad netlink response"), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			conn := nltest.Dial(func(req []netlink.Message) ([]netlink.Message, error) {
				if len(req) != 1 {
					t.Fatalf("want exactly one read: %v", req)
				}
				m := req[0]
				if uint16(m.Header.Type) != unix.NFNL_SUBSYS_NFTABLES<<8|unix.NFT_MSG_GETCHAIN || m.Header.Flags != netlink.Request {
					t.Fatalf("not a read-only exact-chain lookup: %+v", m.Header)
				}
				if len(m.Data) < 4 || string(m.Data[:4]) != string([]byte{unix.NFPROTO_INET, 0, 0, 0}) {
					t.Fatalf("wrong nfgenmsg: %v", m.Data)
				}
				attrs, err := netlink.UnmarshalAttributes(m.Data[4:])
				if err != nil || len(attrs) != 2 {
					t.Fatalf("attrs: %v %v", attrs, err)
				}
				if attrs[0].Type != unix.NFTA_CHAIN_TABLE || string(attrs[0].Data) != "platinum_filter\x00" || attrs[1].Type != unix.NFTA_CHAIN_NAME || string(attrs[1].Data) != "egress_pt_tap_probe\x00" {
					t.Fatalf("wrong lookup target: %v", attrs)
				}
				if tc.err != nil {
					var errno unix.Errno
					if errors.As(tc.err, &errno) {
						return nltest.Error(int(errno), req)
					}
					return nil, tc.err
				}
				// Success, even with an unparseable payload, is never absence.
				m.Data = nil
				return []netlink.Message{m}, nil
			})
			defer conn.Close()
			if got := egressChainAbsentOn(conn, "egress_pt_tap_probe"); got != tc.absent {
				t.Fatalf("absent=%v, want %v", got, tc.absent)
			}
		})
	}
}

func TestEgressAbsenceProbeDialFailureFallsBack(t *testing.T) {
	prev := newEgressProbeConn
	newEgressProbeConn = func() (*netlink.Conn, error) { return nil, unix.EPERM }
	t.Cleanup(func() { newEgressProbeConn = prev })
	if egressChainAbsentNative("egress_pt_tap_probe") {
		t.Fatal("dial failure is not absence")
	}
}

func TestEgressAbsenceSkipsOnlyKernelConfirmedAbsent(t *testing.T) {
	for _, absent := range []bool{true, false} {
		name := "unknown_or_present"
		if absent {
			name = "absent"
		}
		t.Run(name, func(t *testing.T) {
			calls, _ := fakeNetTools(t, "present")
			prev := tryEgressChainAbsent
			tryEgressChainAbsent = func(chain string) bool {
				if chain != egressChainName("pt-tap-probe") {
					t.Fatalf("wrong target %q", chain)
				}
				return absent
			}
			t.Cleanup(func() { tryEgressChainAbsent = prev })
			const ip = "10.42.254.181"
			proxyRegister(ip, "pt-tap-probe", "sbx_egress_absent_test", &egresspolicy.Policy{Proxy: true}, nil, true)
			t.Cleanup(func() { proxyUnregister(ip) })
			clearEgressZombie("pt-tap-probe")
			if proxyLookup(ip) != nil {
				t.Fatal("chain absence must never skip independent proxy cleanup")
			}
			got := strings.Join(calls(), "\n")
			if absent {
				if strings.Contains(got, "platinum_filter") {
					t.Fatalf("proven absent egress chain must not fork filter cleanup: %s", got)
				}
			} else {
				jump := strings.Index(got, "nft -a list chain inet platinum_filter forward")
				probe := strings.Index(got, "nft list chain inet platinum_filter egress_")
				del := strings.Index(got, "nft delete chain inet platinum_filter egress_")
				if jump < 0 || probe < jump || del < probe {
					t.Fatalf("lost original ordered cleanup: %s", got)
				}
			}
		})
	}
}
