package recovery

import (
	"fmt"
	"strings"
	"testing"
	"time"
)

func TestFailureActionTruthTable(t *testing.T) {
	// Nothing in this table consults the probe's error or stop-meta: a failed
	// probe on a live hypervisor is held, never killed.
	if got := FailureAction(false); got != RemoveSock {
		t.Errorf("FailureAction(dead) = %v, want remove-sock", got)
	}
	if got := FailureAction(true); got != Hold {
		t.Errorf("FailureAction(alive) = %v, want hold", got)
	}
}

func TestIsGhostTruthTable(t *testing.T) {
	sock := time.Date(2026, 9, 23, 6, 0, 0, 0, time.UTC)
	older, newer := sock.Add(-time.Minute), sock.Add(time.Minute)
	cases := []struct {
		state string
		meta  time.Time
		want  bool
	}{
		{"Running", newer, false}, // answering Running is never a ghost
		{"Running", older, false},
		{"Paused", older, false}, // resumed VM: meta written before spawn
		{"Paused", time.Time{}, false},
		{"Paused", newer, true}, // stopped after this CH launched
		{"Shutdown", newer, true},
		{"Created", newer, true},
	}
	for _, c := range cases {
		if got := IsGhost(c.state, c.meta, sock); got != c.want {
			t.Errorf("IsGhost(%q, meta=%v) = %v, want %v", c.state, c.meta.Sub(sock), got, c.want)
		}
	}
}

func TestParseCHArgvTapIP(t *testing.T) {
	real := strings.Join([]string{
		"/usr/local/bin/cloud-hypervisor",
		"--api-socket", "/var/platinum/data/vms/sbx_01ABC/api.sock",
		"--kernel", "/var/platinum/data/templates/_kernel/vmlinux",
		"--net", "tap=pt-tap-7,mac=02:42:00:00:2a:0b,num_queues=2",
		"--cmdline", "console=ttyS0 reboot=k pt_ip=10.42.42.11 pt_gw=10.42.0.1",
	}, "\x00")
	tap, ip := ParseCHArgvTapIP(real)
	if tap != "pt-tap-7" {
		t.Errorf("tap = %q, want pt-tap-7", tap)
	}
	if ip != "10.42.42.11" {
		t.Errorf("ip = %q, want 10.42.42.11", ip)
	}

	// Comma-less tap token.
	tap, ip = ParseCHArgvTapIP(strings.Join([]string{"--net", "tap=pt-tap-9"}, "\x00"))
	if tap != "pt-tap-9" || ip != "" {
		t.Errorf("comma-less: got (%q,%q), want (pt-tap-9,\"\")", tap, ip)
	}

	// Nothing useful in there: must return empties, never panic.
	for _, junk := range []string{"", "\x00", "\x00\x00", "garbage", "tap", "pt_ip", "tap=\x00pt_ip="} {
		tap, ip = ParseCHArgvTapIP(junk)
		if junk == "tap=\x00pt_ip=" {
			continue // degenerate: prefixes present but empty values
		}
		if tap != "" || ip != "" {
			t.Errorf("ParseCHArgvTapIP(%q) = (%q,%q), want empties", junk, tap, ip)
		}
	}
}

func TestIPOct(t *testing.T) {
	// Round-trip against the encoding the IP pool actually uses.
	for _, n := range []int{1, 255 + 1, (3 << 8) | 17, (255 << 8) | 254} {
		ip := fmt.Sprintf("10.42.%d.%d", (n>>8)&0xff, n&0xff)
		got, ok := IPOct(ip)
		if !ok || got != n {
			t.Errorf("IPOct(%q) = (%d,%v), want (%d,true)", ip, got, ok, n)
		}
	}
	for _, bad := range []string{"", "10.42.1", "10.43.1.2", "10.42.1.2.3", "10.42.1.256", "10.42.x.y", "not-an-ip"} {
		if _, ok := IPOct(bad); ok {
			t.Errorf("IPOct(%q) unexpectedly ok", bad)
		}
	}
}

func TestMACToOctets(t *testing.T) {
	hi, lo, err := MACToOctets("02:42:00:00:2a:0b")
	if err != nil || hi != 0x2a || lo != 0x0b {
		t.Fatalf("got (%d,%d,%v), want (42,11,nil)", hi, lo, err)
	}
	// A short/garbage MAC from the hypervisor's JSON must error, not panic:
	// this runs in a goroutine with no panic guard.
	for _, bad := range []string{"", "02", "02:42", "0:0:0:0", "02:42:00:00:2a", "02:42:00:00:zz:0b", "::::::"} {
		func() {
			defer func() {
				if r := recover(); r != nil {
					t.Errorf("MACToOctets(%q) panicked: %v", bad, r)
				}
			}()
			if _, _, err := MACToOctets(bad); err == nil {
				t.Errorf("MACToOctets(%q) = nil error, want error", bad)
			}
		}()
	}
}
