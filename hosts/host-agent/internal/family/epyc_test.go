package family

import "testing"

// Snapshot compatibility is gated on hosts.family. CH's --restore enforces a bitwise
// CPUID subset check, so restoring a guest onto a CPU missing features the source
// exposed fails at VCPU init — AVX-512 being the usual culprit (Zen 4 has it, Zen 2/3
// do not).
//
// TWO LIVE DEFECTS this pins:
//
//  1. The whole production fleet reported family="" — EPYC 8434P (Siena) matched no
//     branch, so the gate was silently OFF on every host. Verified against prod:
//     all three hosts had an empty family column.
//
//  2. Rome and Milan collided. The only reachable branch bucketed by the first two
//     digits, so 7452 (Zen 2) and 7443P (Zen 3) both became "epyc74xx" — the scheduler
//     would treat them as interchangeable. That is worse than no classification.
//
// The prefix branches ("epyc 70", "epyc 90") were unreachable: no shipping SKU is
// numbered that way. Generation now comes from the SKU digits themselves.
func TestEpycMicroarch(t *testing.T) {
	cases := []struct{ model, want, why string }{
		// Zen 1 — Naples, 7xx1
		{"AMD EPYC 7251 8-Core Processor", "naples", ""},
		{"AMD EPYC 7401P 24-Core Processor", "naples", ""},

		// Zen 2 — Rome, 7xx2. No AVX-512.
		{"AMD EPYC 7232P 8-Core Processor", "rome", "was epyc72xx"},
		{"AMD EPYC 7402P 24-Core Processor", "rome", "was epyc74xx"},
		{"AMD EPYC 7452 32-Core Processor", "rome", "the candidate US chip"},
		{"AMD EPYC 7702 64-Core Processor", "rome", ""},

		// Zen 3 — Milan, 7xx3. Must NOT share a bucket with Rome.
		{"AMD EPYC 7443P 24-Core Processor", "milan", "collided with Rome before"},
		{"AMD EPYC 7543 32-Core Processor", "milan", ""},
		{"AMD EPYC 7763 64-Core Processor", "milan", ""},

		// Zen 4/5 — EPYC 4004 (Raphael) and 4005 (Grado). OUR AGENT1 FLEET.
		{"AMD EPYC 4245P 6-Core Processor", "grado", "agent1 EM-B130E, was UNCLASSIFIED"},
		{"AMD EPYC 4564P 16-Core Processor", "raphael", "EPYC 4004 Zen 4 edge family"},
		{"AMD EPYC 4565P 16-Core Processor", "grado", "EPYC 4005 Zen 5 edge family"},

		// Zen 4c — Siena, 8xxx. OUR PRODUCTION FLEET.
		{"AMD EPYC 8434P 48-Core Processor", "siena", "prod nl-ams, was UNCLASSIFIED"},
		{"AMD EPYC 8024P 8-Core Processor", "siena", ""},
		{"AMD EPYC 8324P 32-Core Processor", "siena", ""},

		// Zen 4 — Genoa, 9xx4. "epyc 90" matched no real SKU.
		{"AMD EPYC 9354P 32-Core Processor", "genoa", "was UNCLASSIFIED"},
		{"AMD EPYC 9124 16-Core Processor", "genoa", ""},
		{"AMD EPYC 9654 96-Core Processor", "genoa", ""},

		// Zen 5 — Turin, 9xx5.
		{"AMD EPYC 9355 32-Core Processor", "turin", ""},
		{"AMD EPYC 9755 128-Core Processor", "turin", ""},

		// Unknown stays unknown: "" is the safe legacy path (no cross-host migration),
		// which is strictly better than guessing two chips are compatible.
		{"AMD EPYC 1234 Fictional Processor", "", "unknown generation digit"},
		{"AMD Ryzen 9 7950X 16-Core Processor", "", "not an EPYC"},
		{"", "", "empty model"},
	}
	for _, c := range cases {
		got := epycMicroarch(lower(c.model))
		if got != c.want {
			t.Errorf("epycMicroarch(%q) = %q, want %q  %s", c.model, got, c.want, c.why)
		}
	}
}

// The decisive property. If these two ever share a family the scheduler will place a
// Zen 3 snapshot onto Zen 2 silicon and the restore dies at VCPU init, 130s into a
// migration — the failure the family column exists to prevent.
func TestRomeAndMilanAreDistinct(t *testing.T) {
	rome := epycMicroarch(lower("AMD EPYC 7452 32-Core Processor"))
	milan := epycMicroarch(lower("AMD EPYC 7443P 24-Core Processor"))
	if rome == milan {
		t.Fatalf("Rome and Milan share the family %q — different microarchitectures must not pair", rome)
	}
	if rome == "" || milan == "" {
		t.Fatalf("both must classify: rome=%q milan=%q", rome, milan)
	}
}

// End to end through Detect(), which is what the host agent actually calls: the family
// string must be non-empty for our real hardware, and must stay region-scoped so a
// snapshot never crosses datacenters.
func TestDetectClassifiesTheProdFleet(t *testing.T) {
	cpuinfoPath = writeCPUInfo(t, "AuthenticAMD", "AMD EPYC 8434P 48-Core Processor")
	defer func() { cpuinfoPath = "/proc/cpuinfo" }()

	got := Detect("nl-ams")
	if got == "" {
		t.Fatal("prod fleet still unclassified — the compatibility gate stays off")
	}
	if want := "amd-siena-nl-ams"; got != want {
		t.Fatalf("Detect() = %q, want %q", got, want)
	}
	if other := Detect("us-east"); other == got {
		t.Fatal("family must be region-scoped: two regions produced the same family")
	}
}

func TestDetectClassifiesTheAgent1Fleet(t *testing.T) {
	cpuinfoPath = writeCPUInfo(t, "AuthenticAMD", "AMD EPYC 4245P 6-Core Processor")
	defer func() { cpuinfoPath = "/proc/cpuinfo" }()

	if got, want := Detect("fr-par"), "amd-grado-fr-par"; got != want {
		t.Fatalf("Detect() = %q, want %q for the agent1 fleet", got, want)
	}
}

func lower(s string) string {
	b := []byte(s)
	for i := range b {
		if b[i] >= 'A' && b[i] <= 'Z' {
			b[i] += 32
		}
	}
	return string(b)
}
