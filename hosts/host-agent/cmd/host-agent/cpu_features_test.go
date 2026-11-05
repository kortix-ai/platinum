package main

import (
	"encoding/binary"
	"testing"
)

// The two rig hosts of 2026-11-02 (AMD EPYC 4245P, same microcode): the
// 6.8.0-139 kernel no longer offers RDSEED (leaf 7 EBX bit 18), and that one
// bit is what a restore of a snapshot taken on the 6.8.0-88 host failed on.
// The report carries exactly the registers CH compares, so the control plane
// can see the difference.
func TestCPUFeatureMapCarriesTheRegistersCHCompares(t *testing.T) {
	entries := []cpuidEntry{
		{function: 0x0, eax: 0x10},
		{function: 0x1, ecx: 0xf6d83203, edx: 0x178bfbff, ebx: 0x12345678},
		{function: 0x7, index: 0, eax: 1, ebx: 0xf1bb07ab, ecx: 0x405fce, edx: 0x10 | 1<<22 | 1<<24},
		{function: 0x7, index: 1, eax: 0x30 | 1<<21, edx: 0xff},
		{function: 0xd, index: 1, eax: 0xf},
		{function: 0x8000_0001, ecx: 0x75c237ff, edx: 0x2fd3fbff},
		{function: 0x4000_0000, eax: 0x4000_0001, ebx: 0x4b4d564b},
		{function: 0x4000_0001, eax: 0x1007afb},
	}
	got := cpuFeatureMap(entries)
	want := map[string]uint32{
		"0x1.0.ecx": 0xf6d83203, "0x1.0.edx": 0x178bfbff,
		"0x7.0.eax": 1, "0x7.0.ebx": 0xf1bb07ab, "0x7.0.ecx": 0x405fce,
		// AMX bits are cleared as CH clears them: they never reach a snapshot.
		"0x7.0.edx": 0x10, "0x7.1.eax": 0x30,
		"0x80000001.0.ecx": 0x75c237ff, "0x80000001.0.edx": 0x2fd3fbff,
		"0x40000000.0.eax": 0x4000_0001,
		"0x40000001.0.eax": 0x1007afb, "0x40000001.0.ebx": 0, "0x40000001.0.ecx": 0, "0x40000001.0.edx": 0,
	}
	if len(got) != len(want) {
		t.Fatalf("report has %d registers, want %d: %v", len(got), len(want), got)
	}
	for k, v := range want {
		if got[k] != v {
			t.Errorf("%s = %#x, want %#x", k, got[k], v)
		}
	}
	if cpuFeatureMap(nil) != nil {
		t.Fatal("no KVM answer must report nothing, not an empty feature set")
	}
}

// The ioctl's buffer is struct kvm_cpuid2: nent, padding, then 40-byte entries.
func TestParseKVMCPUIDLayout(t *testing.T) {
	b := make([]byte, 2*40)
	put := func(i, off int, v uint32) { binary.LittleEndian.PutUint32(b[i*40+off:], v) }
	put(0, 0, 0x7)
	put(0, 4, 0)
	put(0, 8, 1) // flags: significant index
	put(0, 16, 0xf1bf07ab)
	put(1, 0, 0x8000_0001)
	put(1, 20, 0x75c237ff)
	got := parseKVMCPUID(b, 2)
	if len(got) != 2 || got[0].function != 7 || got[0].ebx != 0xf1bf07ab || got[1].function != 0x8000_0001 || got[1].ecx != 0x75c237ff {
		t.Fatalf("parsed %+v", got)
	}
	if n := len(parseKVMCPUID(b, 5)); n != 2 {
		t.Fatalf("an nent past the buffer parsed %d entries, want the 2 that are there", n)
	}
}
