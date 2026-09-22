// Package family classifies a host into a snapshot-compatibility
// group that the CP scheduler uses as the migratability anchor. The
// exported Detect function is the only entry point — everything else
// is internal classification logic kept private so the family taxonomy
// has exactly one source of truth.
package family

// Snapshot-compatibility family. Two hosts share a family iff a CH
// snapshot taken on one will successfully restore on the other. CH's
// restore-time check is a bitwise CPUID subset across leaves 0x1 and
// 0x7 (vendor + family + per-feature flags); in practice that comes
// down to **same CPU vendor + same micro-architecture generation +
// same region**. Anything else fails at first VCPU init with the
// cryptic `CpuidCheckCompatibility` error we hit on waw-3 → pt-h1
// (Intel Haswell → AMD Epyc) — only after the host-agent had spent
// ~70 s pulling the snapshot bytes from S3.
//
// The string we emit is the scheduler's anchor. Two hosts with the
// same `family` value are guaranteed (by construction) to satisfy CH's
// restore check; two with different values are guaranteed (also by
// construction) to fail it. The CP refuses cross-family migrations up
// front, so we never even start the bytes copy when the destination
// can't restore.
//
// Shape: `<vendor>-<microarch>-<region>`, lowercase, dash-separated.
// Examples observed in production today:
//   intel-haswell-fr-par     (pt-h2: E5-2620v3)
//   intel-haswell-waw-3      (waw-3:    E3-1231v3)
//   amd-epyc-fr-par          (pt-h1: EPYC 7232P)
//
// Why microarch and not the full CPU model:
//   - Same-microarch SKUs share the CPUID feature set we care about
//     (AVX/AVX2/AVX-512/BMI2/etc. — what CH actually checks).
//   - Different SKUs within a microarch differ only on core count
//     and cache size, which CH's restore check is indifferent to.
//   - Two E5-2620v3 boxes in the same DC are migration-safe; treating
//     them as one family means we don't accidentally restrict the
//     scheduler to N=1 trivial families.
//
// Why region in the key:
//   - Even with identical CPUs across regions, the inter-DC link is
//     not the kind of link you want to live-migrate over (latency,
//     bandwidth, NAT). Family encodes "migration-cheap neighbours,"
//     and that's an intra-region property.
//
// Why not include kernel/CH version:
//   - We pin those fleet-wide via host-install.sh; if they ever drift
//     we'd want to surface the drift as an alert, not as a fragmented
//     family taxonomy. Add it here only if we ship multi-version live
//     fleets, which we don't today.

import (
	"bufio"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"regexp"
	"sort"
	"strings"
)

// Detect reads /proc/cpuinfo once and returns the family string
// for this host. Pure function (no globals, no IO past /proc/cpuinfo)
// so tests can shadow the file path by setting `cpuinfoPath`. Failure
// modes degrade to "" — the CP treats an empty family as "legacy host,
// no cross-host migration of its sandboxes" rather than misclassifying
// it into the wrong group.
func Detect(region string) string {
	vendor, model := readCPUVendorAndModel(cpuinfoPath)
	if vendor == "" || region == "" {
		return ""
	}
	micro := microarchFor(vendor, model)
	if micro == "" {
		return ""
	}
	return strings.ToLower(strings.Join([]string{
		shortVendor(vendor), micro, region,
	}, "-"))
}

// CPUModel returns this host's raw /proc/cpuinfo "model name" string
// (e.g. "Intel(R) Xeon(R) CPU E5-2620 v3 @ 2.40GHz"), or "" if unreadable.
// The CP uses it as the migration-compatibility key: the model pins vendor +
// microarch + base/TSC clock, and CH's --restore requires ALL THREE to match
// (CPUID subset + KVM_SET_TSC_KHZ). family (microarch-only) is too coarse —
// same-microarch SKUs with different clocks fail at resume with SetTscKhz.
func CPUModel() string {
	_, model := readCPUVendorAndModel(cpuinfoPath)
	return model
}

// CPUFeatureDigest returns a stable 16-hex-character digest of this host's
// exposed CPU feature flags, or "" if /proc/cpuinfo is unreadable.
//
// Family and CPUModel both stop at the SKU, and that is not enough. CH's
// --restore requires the target's CPUID to be a bitwise superset of the
// source's, and two hosts can report an identical model name and an identical
// microcode revision while still exposing different feature bits: firmware
// settings, kernel mitigations and platform topology all move them
// independently of the part number. Observed in the field on a same-model,
// same-microcode pair that differed in `rdseed` — CPUID leaf 7, EBX bit 18,
// which is precisely the leaf and register CH names when it refuses:
//
//	Detected incompatible CPUID entry: leaf=0x7 (subleaf=0x0), register='EBX',
//	compatible_check='BitwiseSubset'
//
// The flags line is what the kernel decided to expose, which is the closest
// cheap proxy for what CH will hand the guest. Sorted before hashing so the
// kernel's ordering cannot change the digest, and deduplicated so a repeated
// flag cannot either.
func CPUFeatureDigest() string {
	flags := readCPUFlags(cpuinfoPath)
	if len(flags) == 0 {
		return ""
	}
	sum := sha256.Sum256([]byte(strings.Join(flags, " ")))
	return hex.EncodeToString(sum[:])[:16]
}

// readCPUFlags returns the first core's `flags` line, deduplicated and sorted.
func readCPUFlags(path string) []string {
	f, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	for sc.Scan() {
		line := sc.Text()
		if !strings.HasPrefix(line, "flags") {
			continue
		}
		i := strings.Index(line, ":")
		if i < 0 {
			return nil
		}
		seen := map[string]struct{}{}
		out := []string{}
		for _, fl := range strings.Fields(line[i+1:]) {
			if _, dup := seen[fl]; dup {
				continue
			}
			seen[fl] = struct{}{}
			out = append(out, fl)
		}
		sort.Strings(out)
		return out
	}
	return nil
}

// cpuinfoPath is the source of CPU identity. Overridable in tests.
var cpuinfoPath = "/proc/cpuinfo"

// readCPUVendorAndModel pulls just the two fields we need. Returns
// the FIRST core's values — every core on a sane single-socket box
// reports the same identity, and we don't run on heterogeneous
// big.LITTLE / hybrid sockets today.
func readCPUVendorAndModel(path string) (vendor, model string) {
	f, err := os.Open(path)
	if err != nil {
		return "", ""
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := sc.Text()
		if vendor == "" && strings.HasPrefix(line, "vendor_id") {
			vendor = strings.TrimSpace(strings.TrimPrefix(line[strings.Index(line, ":")+1:], " "))
		}
		if model == "" && strings.HasPrefix(line, "model name") {
			model = strings.TrimSpace(strings.TrimPrefix(line[strings.Index(line, ":")+1:], " "))
		}
		if vendor != "" && model != "" {
			return vendor, model
		}
	}
	return vendor, model
}

// shortVendor maps the kernel's vendor_id strings to a stable label.
// We don't trust the raw string for the family key because future
// kernels could change capitalization and silently fragment the
// taxonomy across host-agent versions.
func shortVendor(v string) string {
	switch v {
	case "GenuineIntel":
		return "intel"
	case "AuthenticAMD":
		return "amd"
	}
	// Unknown vendor → return lowercased original. Hosts with novel
	// silicon (Ampere, Hygon, Loongson) end up in their own families
	// keyed by whatever the kernel reports — safe default since they
	// can't migrate to each other or to Intel/AMD anyway.
	return strings.ToLower(v)
}

// microarchFor classifies a model name into a microarch label. The
// classification is deliberately coarse — we want "all v3 Xeons
// together" not "every SKU in its own bucket." The mapping covers the
// CPU families we actually buy from Hetzner / Scaleway today; new
// silicon falls through to "unknown" which the caller treats as
// "single-member family, no cross-host migration." That degrades to
// today's behaviour, so adding a host whose CPU we haven't classified
// here is safe — it just doesn't gain the cross-host fast path until
// someone adds it to this table.
//
// References (and why each one is the right bucket):
//   - Intel Xeon E3/E5 v3 / E7 v2 → Haswell. Same AVX2 + BMI2 set,
//     same FPU layout that CH's CPUID subset check looks at.
//   - Intel Xeon E5 v4 → Broadwell.
//   - Intel Xeon Scalable Gen 1 (Skylake-SP).
//   - Intel Xeon Gen 2 (Cascade Lake-SP).
//   - Intel Xeon Gen 3 (Ice Lake-SP).
//   - Intel Xeon Gen 4 (Sapphire Rapids).
//   - AMD EPYC 7001 (Naples) / 7002 (Rome) / 7003 (Milan) / 9004 (Genoa) —
//     each generation gets its own bucket because AVX-512 + per-gen
//     feature flags shift, and CH's restore would refuse a 7001→7003
//     restore even though the marketing name says "EPYC" on both.
func microarchFor(vendor, model string) string {
	model = strings.ToLower(model)
	switch shortVendor(vendor) {
	case "intel":
		switch {
		case strings.Contains(model, "e3-12") && strings.Contains(model, "v3"):
			return "haswell"
		case strings.Contains(model, "e5-2") && strings.Contains(model, "v3"):
			return "haswell"
		case strings.Contains(model, "e5-2") && strings.Contains(model, "v4"):
			return "broadwell"
		case strings.Contains(model, "platinum 81") || strings.Contains(model, "gold 61"):
			return "skylake-sp"
		case strings.Contains(model, "platinum 82") || strings.Contains(model, "gold 62"):
			return "cascadelake-sp"
		case strings.Contains(model, "platinum 83") || strings.Contains(model, "gold 63"):
			return "icelake-sp"
		case strings.Contains(model, "platinum 84") || strings.Contains(model, "gold 64"):
			return "sapphirerapids"
		}
	case "amd":
		return epycMicroarch(model)
	}
	return ""
}

// epycMicroarch maps an EPYC model string to its GENERATION.
//
// The previous implementation matched on prefixes like "epyc 70" and "epyc 90".
// No shipping EPYC SKU is numbered that way — they are 7251/7402/7443P/8434P/
// 9354 — so those branches were unreachable, and the only live branch bucketed
// by the first two digits ("epyc74xx"), which merges Rome 7452 with Milan 7443P.
// Two different microarchitectures in one bucket is worse than no bucket at all:
// the scheduler would call them interchangeable and CH's restore would fail at
// VCPU init on a CPUID subset check. Meanwhile our entire production fleet
// (EPYC 8434P, Siena) matched nothing and reported "" — so the compatibility
// gate has been silently OFF everywhere.
//
// AMD encodes the generation in the SKU number, so decode that instead:
//
//	7xx1 Naples (Zen 1)    7251, 7351P, 7401P, 7551
//	7xx2 Rome   (Zen 2)    7232P, 7302, 7402P, 7452, 7702      — no AVX-512
//	7xx3 Milan  (Zen 3)    7313, 7443P, 7543, 7713             — no AVX-512
//	8xxx Siena  (Zen 4c)   8024P, 8224P, 8324P, 8434P          — AVX-512
//	9xx4 Genoa  (Zen 4)    9124, 9354, 9654                    — AVX-512
//	9xx5 Turin  (Zen 5)    9135, 9355, 9755                    — AVX-512
//
// AVX-512 is called out because it is the feature most likely to make a restore
// refuse: a guest that saw it on Zen 4 cannot be restored onto Zen 2/3.
//
// Anything unrecognised still returns "" — the safe legacy path (no cross-host
// migration) rather than a guess that could pair incompatible silicon.
func epycMicroarch(model string) string {
	m := epycSkuRe.FindStringSubmatch(model)
	if len(m) < 2 {
		return ""
	}
	sku := m[1]
	switch sku[0] {
	case '8':
		return "siena"
	case '7':
		switch sku[3] {
		case '1':
			return "naples"
		case '2':
			return "rome"
		case '3':
			return "milan"
		}
	case '9':
		switch sku[3] {
		case '4':
			return "genoa"
		case '5':
			return "turin"
		}
	}
	return ""
}

// epycSkuRe captures the full 4-digit EPYC SKU (7452, 8434, 9354) — the whole
// number is needed because the FIRST digit selects the family and the LAST digit
// selects the generation within it.
var epycSkuRe = regexp.MustCompile(`epyc (\d{4})`)
