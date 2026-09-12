package recovery

import "testing"

// The IP a live hypervisor holds must be recoverable from its own argv, with no
// help from ch-remote, the jaildir, or the guest.
//
// This is the input to the reservation that runs before recovery on host-agent
// startup. usedIPs lives in memory, so a restart begins with an empty pool; it
// was refilled only by trackVM, which runs AFTER a successful entryFromDisk, and
// entryFromDisk talks to ch-remote with a 2 s timeout. A VM whose probe fails is
// deliberately held rather than reaped — so it keeps running, keeps its address,
// and its slot looks free. allocIP() then hands that address to a second live VM.
//
// The two ARP-fight: DNS still resolves (short UDP to the gateway) while every
// TCP connection dies. Nothing is marked failed, both rows read 'running',
// health is green — it surfaces as a session that hangs. Prod 2026-08-04, after
// a host roll: two Kortix sandboxes on node-4 both on 10.42.1.2, both with dead
// web traffic, for hours.
//
// If parsing ever stops finding the IP, the reservation silently reserves
// nothing and the collision comes straight back — hence these cases.

// A cloud-hypervisor argv, NUL-separated exactly as /proc/<pid>/cmdline gives it.
func argv(parts ...string) string {
	out := ""
	for i, p := range parts {
		if i > 0 {
			out += "\x00"
		}
		out += p
	}
	return out
}

func TestParseCHArgvTapIP_RealCloudHypervisorArgv(t *testing.T) {
	// Shape taken from a live prod VM: pt_ip rides inside the space-joined
	// --cmdline token, NOT as its own argv element.
	cl := argv(
		"/usr/local/bin/cloud-hypervisor",
		"--api-socket", "/var/platinum/data/vms/sbx_01KZ7NESB/api.sock",
		"--net", "tap=pt-tap-637,mac=02:42:00:00:01:02",
		"--cmdline", "console=hvc0 root=/dev/vda pt_ip=10.42.1.2 pt_gw=10.42.0.1 pt_mask=16",
	)
	tap, ip := ParseCHArgvTapIP(cl)
	if tap != "pt-tap-637" {
		t.Fatalf("tap = %q, want pt-tap-637", tap)
	}
	if ip != "10.42.1.2" {
		t.Fatalf("ip = %q, want 10.42.1.2 — the reservation would find nothing and the pool would hand this address out again", ip)
	}
}

func TestParseCHArgvTapIP_NoIPPresent(t *testing.T) {
	// Some processes genuinely carry no pt_ip. Reserving a bogus slot is worse
	// than reserving none: it would leak an address out of the pool on every
	// restart until exhaustion.
	_, ip := ParseCHArgvTapIP(argv("/usr/local/bin/cloud-hypervisor", "--api-socket", "/x/api.sock"))
	if ip != "" {
		t.Fatalf("ip = %q, want empty", ip)
	}
}

func TestIPOct_RoundTripsThePoolEncoding(t *testing.T) {
	// The slot key must match what allocIP/releaseIP use, or the reservation
	// marks a DIFFERENT slot than the one actually in use — the bug would look
	// fixed while still handing out live addresses.
	cases := []struct {
		ip   string
		want int
	}{
		{"10.42.1.2", (1 << 8) | 2},
		{"10.42.0.1", (0 << 8) | 1},
		{"10.42.2.124", (2 << 8) | 124},
		{"10.42.255.254", (255 << 8) | 254},
	}
	for _, c := range cases {
		got, ok := IPOct(c.ip)
		if !ok || got != c.want {
			t.Fatalf("IPOct(%s) = (%d,%v), want (%d,true)", c.ip, got, ok, c.want)
		}
	}
}

func TestIPOct_RejectsAddressesOutsideThePool(t *testing.T) {
	// Anything not in the allocator's /16 must not consume a slot.
	for _, ip := range []string{"192.168.1.2", "10.43.1.2", "", "garbage", "10.42.1"} {
		if _, ok := IPOct(ip); ok {
			t.Fatalf("IPOct(%q) accepted an address outside the pool", ip)
		}
	}
}

func TestParseCHArgvTapIP_ThePreciseProdCollision(t *testing.T) {
	// Both VMs from the incident. Each must yield 10.42.1.2 -> slot 258, which is
	// what makes the second allocation refuse the address instead of duplicating
	// it.
	for _, cl := range []string{
		argv("/usr/local/bin/cloud-hypervisor", "--api-socket", "/var/platinum/data/vms/sbx_01KZ67VK/api.sock",
			"--cmdline", "console=hvc0 pt_ip=10.42.1.2 pt_gw=10.42.0.1"),
		argv("/usr/local/bin/cloud-hypervisor", "--api-socket", "/var/platinum/data/vms/sbx_01KZ7NESB/api.sock",
			"--cmdline", "console=hvc0 pt_ip=10.42.1.2 pt_gw=10.42.0.1"),
	} {
		_, ip := ParseCHArgvTapIP(cl)
		oct, ok := IPOct(ip)
		if !ok || oct != (1<<8)|2 {
			t.Fatalf("got ip=%q oct=%d ok=%v, want 10.42.1.2 -> 258", ip, oct, ok)
		}
	}
}
