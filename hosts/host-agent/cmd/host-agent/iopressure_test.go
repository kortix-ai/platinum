package main

import "testing"

// The heartbeat's I/O-pressure field, added 2026-08-13 after prod ams-1 was
// cordoned as "can't boot guests" while booting guests in 897 ms. It could not
// finish reflink clones (735,196 ms for one backup clone), and no signal the
// heartbeat carried could say so: cpu_used_pct read 7.4% because FICLONE moves
// no data — the work is kernel metadata, so the device queue saturates while
// user CPU stays idle. PSI `some avg10` read 32.11 at the same moment.
//
// The parse is the whole contract: get it wrong and the CP either sees nothing
// or, worse, sees a number that means something else.
func TestParseIOPressureSome(t *testing.T) {
	// Verbatim /proc/pressure/io shape (the ams-1 numbers).
	const real = "some avg10=32.11 avg60=25.02 avg300=12.44 total=1055923118\n" +
		"full avg10=16.25 avg60=12.11 avg300=6.02 total=498115501\n"

	got, ok := parseIOPressureSome(real)
	if !ok || got != 32.11 {
		t.Fatalf("some avg10: got %v ok=%v, want 32.11 true", got, ok)
	}

	// It must read the SOME line, not whichever line happens to be first. A
	// parser that took `full` would have reported 16.25 for the same host and
	// under-stated the stall that mattered.
	swapped := "full avg10=16.25 avg60=12.11 avg300=6.02 total=498115501\n" +
		"some avg10=32.11 avg60=25.02 avg300=12.44 total=1055923118\n"
	if got, ok := parseIOPressureSome(swapped); !ok || got != 32.11 {
		t.Fatalf("some line found by name: got %v ok=%v, want 32.11 true", got, ok)
	}

	// avg10, not avg60/avg300/total. The cordon it feeds decides on a
	// 90-second symptom; a 5-minute average cannot describe that window, and
	// `total` is a monotonic microsecond counter that is not a percentage at
	// all (it would ship 1055923118 and be rejected by the CP's 0..100 bound).
	if got, _ := parseIOPressureSome("some avg10=1.00 avg60=2.00 avg300=3.00 total=4\n"); got != 1.00 {
		t.Fatalf("must read avg10, got %v", got)
	}

	// Unavailable / malformed / out-of-range ⇒ NOT ok, so the caller omits the
	// field. Zero would be a lie the CP cannot distinguish from a quiet host,
	// and an out-of-range value fails the CP's Zod bound, which throws away the
	// ENTIRE heartbeat body (hosts.ts: HeartbeatBody.parse), not just this key.
	for _, bad := range []string{
		"",
		"full avg10=16.25 avg60=12.11 avg300=6.02 total=498115501\n", // no some line
		"some avg60=25.02 avg300=12.44 total=1055923118\n",           // no avg10
		"some avg10=notanumber avg60=25.02\n",
		"some avg10=-1.00 avg60=25.02\n",
		"some avg10=100.01 avg60=25.02\n",
		"somewhere avg10=5.00\n", // prefix must be the field, not a substring
	} {
		if got, ok := parseIOPressureSome(bad); ok {
			t.Fatalf("unreadable PSI must report ok=false, got %v from %q", got, bad)
		}
	}

	// 100.00 is a real reading (every task stalled for the whole window) and
	// must survive the range check that rejects 100.01.
	if got, ok := parseIOPressureSome("some avg10=100.00 avg60=99.00\n"); !ok || got != 100.00 {
		t.Fatalf("100%% is a legal reading: got %v ok=%v", got, ok)
	}
}

// readIOPressure must never crash or invent a number on a host without PSI
// (no CONFIG_PSI, or a developer's macOS box). Whatever this machine is, the
// only legal outcomes are a real percentage or ok=false.
func TestReadIOPressureIsSafeWithoutPSI(t *testing.T) {
	got, ok := readIOPressure()
	if !ok && got != 0 {
		t.Fatalf("not-ok must carry no value, got %v", got)
	}
	if ok && (got < 0 || got > 100) {
		t.Fatalf("out-of-range PSI would poison the whole heartbeat: %v", got)
	}
}
