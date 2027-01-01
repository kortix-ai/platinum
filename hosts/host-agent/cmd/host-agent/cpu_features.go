package main

import (
	"encoding/binary"
	"fmt"
	"sync"
)

// ── WHICH HOSTS CAN RESTORE A MEMORY SNAPSHOT TAKEN HERE ────────────────────
//
// cloud-hypervisor refuses a --restore whose snapshot names a CPU feature the
// destination does not offer: it compares the CPUID the source generated with
// the one the destination generates, register by register
// (CpuidFeatureEntry::checked_feature_entry_list, v52), and the generated CPUID
// is KVM_GET_SUPPORTED_CPUID with a few fixed edits. So the host's KVM-supported
// CPUID is what decides, and it depends on the KERNEL, not only on the silicon.
//
// Rig 2026-11-02: two AMD EPYC 4245P hosts, same microcode, same CH binary.
// jang (6.8.0-88) offers RDSEED, allen-metal (6.8.0-139, which turns RDSEED off
// on Zen 5 for its erratum) does not. A snapshot taken on jang died on
// allen-metal at restore with "Detected incompatible CPUID entry: leaf=0x7
// (subleaf=0x0), register='EBX' ... source 0xf1bf07ab, destination 0xf1bb07ab"
// (bit 18), and the other direction worked. Both hosts had the same family
// (vendor + microarch), which is all placement compared.
//
// The host reports the registers CH checks; the control plane holds a memory
// resume to hosts whose registers are a superset of the source's
// (apps/api/src/cpuFeatures.ts).

// cpuidEntry is one struct kvm_cpuid_entry2 (the fields CH reads).
type cpuidEntry struct {
	function, index    uint32
	eax, ebx, ecx, edx uint32
}

// cpuFeatureRegs is what CH v52 checks at restore, as function, index and the
// registers of that leaf. Bitwise-subset registers and the two "not greater"
// ones (the highest leaf-7 subleaf, the highest KVM leaf) are both carried; the
// control plane knows which is which.
var cpuFeatureRegs = []struct {
	function, index uint32
	regs            []string
}{
	{0x1, 0, []string{"ecx", "edx"}},
	{0x7, 0, []string{"eax", "ebx", "ecx", "edx"}},
	{0x7, 1, []string{"eax"}},
	{0x8000_0001, 0, []string{"ecx", "edx"}},
	{0x4000_0000, 0, []string{"eax"}},
	{0x4000_0001, 0, []string{"eax", "ebx", "ecx", "edx"}},
}

// CH clears the AMX bits unless its VM config enables AMX, which ours never
// does, so they never reach a snapshot and must not keep a host out.
const (
	amxLeaf7Sub0EDX = 1<<22 | 1<<24 | 1<<25 // AMX_BF16, AMX_TILE, AMX_INT8
	amxLeaf7Sub1EAX = 1 << 21               // AMX_FP16
)

// cpuFeatureMap turns KVM's supported CPUID into the report: "0x7.0.ebx" ->
// register value. A leaf KVM does not list is left out (the control plane
// reads a missing register as zero on a host that reports any).
func cpuFeatureMap(entries []cpuidEntry) map[string]uint32 {
	out := map[string]uint32{}
	for _, want := range cpuFeatureRegs {
		for _, e := range entries {
			if e.function != want.function || e.index != want.index {
				continue
			}
			for _, r := range want.regs {
				v := map[string]uint32{"eax": e.eax, "ebx": e.ebx, "ecx": e.ecx, "edx": e.edx}[r]
				switch {
				case want.function == 0x7 && want.index == 0 && r == "edx":
					v &^= amxLeaf7Sub0EDX
				case want.function == 0x7 && want.index == 1 && r == "eax":
					v &^= amxLeaf7Sub1EAX
				}
				out[fmt.Sprintf("0x%x.%d.%s", want.function, want.index, r)] = v
			}
			break
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// hostCPUFeatures is read once: KVM's supported CPUID does not change while
// the kernel runs. nil when /dev/kvm cannot answer (the control plane then
// treats this host as unknown, which is what it did before the report).
var hostCPUFeatures = sync.OnceValue(func() map[string]uint32 { return cpuFeatureMap(kvmSupportedCPUID()) })

// parseKVMCPUID reads n struct kvm_cpuid_entry2 (40 bytes each) from b.
func parseKVMCPUID(b []byte, n int) []cpuidEntry {
	const entrySize = 40
	out := make([]cpuidEntry, 0, n)
	for i := 0; i < n && (i+1)*entrySize <= len(b); i++ {
		e := b[i*entrySize:]
		u := func(off int) uint32 { return binary.LittleEndian.Uint32(e[off:]) }
		out = append(out, cpuidEntry{function: u(0), index: u(4), eax: u(12), ebx: u(16), ecx: u(20), edx: u(24)})
	}
	return out
}
