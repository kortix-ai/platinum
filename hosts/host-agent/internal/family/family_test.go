package family

import (
	"os"
	"path/filepath"
	"testing"
)

// writeCPUInfo writes a single-core /proc/cpuinfo-shaped file with the
// given vendor + model lines and returns its path. Mirrors the
// kernel's exact "vendor_id\t: ..." formatting so the parser reads
// what real hardware emits.
func writeCPUInfo(t *testing.T, vendor, model string) string {
	t.Helper()
	dir := t.TempDir()
	p := filepath.Join(dir, "cpuinfo")
	content := "processor\t: 0\n" +
		"vendor_id\t: " + vendor + "\n" +
		"cpu family\t: 6\n" +
		"model name\t: " + model + "\n"
	if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
		t.Fatalf("write %s: %v", p, err)
	}
	return p
}

// TestDetectFamily_RealFleet covers every (vendor, microarch, region)
// tuple actually deployed in prod today plus the immediate neighbours
// we'd buy next from Hetzner. A regression here would silently
// fragment the scheduler's view of migratability — so the table is
// the contract.
func TestDetectFamily_RealFleet(t *testing.T) {
	tests := []struct {
		name   string
		vendor string
		model  string
		region string
		want   string
	}{
		{"pt-h2 fr-par-2", "GenuineIntel", "Intel(R) Xeon(R) CPU E5-2620 v3 @ 2.40GHz", "fr-par", "intel-haswell-fr-par"},
		{"waw-3", "GenuineIntel", "Intel(R) Xeon(R) CPU E3-1231 v3 @ 3.40GHz", "waw-3", "intel-haswell-waw-3"},
		{"pt-h1 fr-par-2", "AuthenticAMD", "AMD EPYC 7232P 8-Core Processor", "fr-par", "amd-rome-fr-par"},
		{"agent1 EM-B130E", "AuthenticAMD", "AMD EPYC 4245P 6-Core Processor", "fr-par", "amd-grado-fr-par"},
		// EPYC SKUs classify by GENERATION now, not by the first two digits.
		// 7232P and 7402P are both 7xx2 = Rome (Zen 2), so they share a family —
		// which is correct: they have the same CPUID feature set. The old
		// "epyc72xx"/"epyc74xx" split was arbitrary, and the same scheme merged
		// Rome 7452 with Milan 7443P, which is the dangerous direction.
		//
		// Sharing a family is safe because family is only the COARSE gate: the
		// exact key is hosts.metadata.cpuModel (see CPUModel's doc), which pins
		// base/TSC clock as well and is what CH's --restore actually needs.
		{"hetzner AX102 EPYC 7402P", "AuthenticAMD", "AMD EPYC 7402P 24-Core Processor", "hel-1", "amd-rome-hel-1"},
		{"AWS m5 Skylake", "GenuineIntel", "Intel(R) Xeon(R) Platinum 8175M CPU @ 2.50GHz", "us-east-1", "intel-skylake-sp-us-east-1"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			cpuinfoPath = writeCPUInfo(t, tc.vendor, tc.model)
			defer func() { cpuinfoPath = "/proc/cpuinfo" }()
			got := Detect(tc.region)
			if got != tc.want {
				t.Fatalf("got %q want %q (vendor=%q model=%q region=%q)", got, tc.want, tc.vendor, tc.model, tc.region)
			}
		})
	}
}

// TestDetectFamily_DegradesSafely covers the failure-mode contract:
// when we can't classify the CPU (missing /proc/cpuinfo, unknown
// microarch, empty region) we return "" — the CP treats empty as
// "no cross-host migration." Misclassifying into the wrong family
// would be the unsafe outcome (CH /restore failure 130 s into a
// migration); returning "" keeps the host on the safe legacy path.
func TestDetectFamily_DegradesSafely(t *testing.T) {
	t.Run("empty region", func(t *testing.T) {
		cpuinfoPath = writeCPUInfo(t, "GenuineIntel", "Intel(R) Xeon(R) CPU E5-2620 v3")
		defer func() { cpuinfoPath = "/proc/cpuinfo" }()
		if got := Detect(""); got != "" {
			t.Fatalf("empty region should yield empty family, got %q", got)
		}
	})

	t.Run("missing cpuinfo", func(t *testing.T) {
		cpuinfoPath = "/nonexistent/path/cpuinfo"
		defer func() { cpuinfoPath = "/proc/cpuinfo" }()
		if got := Detect("fr-par"); got != "" {
			t.Fatalf("missing cpuinfo should yield empty family, got %q", got)
		}
	})

	t.Run("unknown silicon", func(t *testing.T) {
		cpuinfoPath = writeCPUInfo(t, "Hygon Genuine", "Hygon C86 7185 32-core Processor")
		defer func() { cpuinfoPath = "/proc/cpuinfo" }()
		// Hygon/etc fall through the switch → empty microarch → empty family.
		// Specifically not "hygon--fr-par" — the empty middle would be a silent
		// scheduling bug.
		if got := Detect("fr-par"); got != "" {
			t.Fatalf("unknown microarch should yield empty family, got %q", got)
		}
	})
}

// TestDetectFamily_StableAcrossSiblings: two Haswell Xeons with
// different exact SKUs in the same region must land in the SAME
// family. This is the property the scheduler relies on — without it
// "buy three identical boxes" produces three single-member families
// and migration is never possible.
func TestDetectFamily_StableAcrossSiblings(t *testing.T) {
	cpuinfoPath = writeCPUInfo(t, "GenuineIntel", "Intel(R) Xeon(R) CPU E5-2620 v3 @ 2.40GHz")
	defer func() { cpuinfoPath = "/proc/cpuinfo" }()
	a := Detect("fr-par")

	cpuinfoPath = writeCPUInfo(t, "GenuineIntel", "Intel(R) Xeon(R) CPU E5-2680 v3 @ 2.50GHz")
	b := Detect("fr-par")

	if a == "" || a != b {
		t.Fatalf("sibling Haswell SKUs in same region should share a family; got %q vs %q", a, b)
	}
}

// TestCPUModel_IsTheMigrationKey: family deliberately groups sibling SKUs
// (above) for SCHEDULING, but those siblings (E5-2620 v3 @ 2.40GHz vs
// E5-2680 v3 @ 2.50GHz) have DIFFERENT base/TSC clocks, so a CH snapshot
// can't restore across them (SetTscKhz EINVAL — Haswell has no TSC scaling).
// Migration therefore keys on CPUModel, NOT family: the full model string
// must be returned verbatim (it carries the "@ X.XXGHz" clock), and two
// same-family siblings must yield DIFFERENT model strings so the CP refuses
// an unsafe cross-clock migration.
func TestCPUModel_IsTheMigrationKey(t *testing.T) {
	const m1 = "Intel(R) Xeon(R) CPU E5-2620 v3 @ 2.40GHz"
	const m2 = "Intel(R) Xeon(R) CPU E5-2680 v3 @ 2.50GHz"
	cpuinfoPath = writeCPUInfo(t, "GenuineIntel", m1)
	defer func() { cpuinfoPath = "/proc/cpuinfo" }()
	if got := CPUModel(); got != m1 {
		t.Fatalf("CPUModel should return the model verbatim; got %q want %q", got, m1)
	}
	cpuinfoPath = writeCPUInfo(t, "GenuineIntel", m2)
	if got := CPUModel(); got != m2 {
		t.Fatalf("CPUModel should return the model verbatim; got %q want %q", got, m2)
	}
	// Same family, different model → migration gate (cpuModel) refuses; that's
	// the whole point.
	if Detect("fr-par") == "" {
		t.Fatal("sanity: model should classify into a family")
	}
	if m1 == m2 {
		t.Fatal("the two SKUs must differ as model strings")
	}
}

// TestCPUModel_MissingCpuinfo degrades to "" so the CP falls back to the
// conservative full-family match rather than treating absent as "matches".
func TestCPUModel_MissingCpuinfo(t *testing.T) {
	cpuinfoPath = "/nonexistent/path/cpuinfo"
	defer func() { cpuinfoPath = "/proc/cpuinfo" }()
	if got := CPUModel(); got != "" {
		t.Fatalf("missing cpuinfo should yield empty model, got %q", got)
	}
}
