//go:build linux

package main

import (
	"encoding/binary"
	"log"
	"os"
	"runtime"
	"unsafe"

	"golang.org/x/sys/unix"
)

// KVM_GET_SUPPORTED_CPUID = _IOWR(KVMIO 0xAE, 0x05, struct kvm_cpuid2 (8 bytes)).
const kvmGetSupportedCPUID = 0xc008ae05

// kvmSupportedCPUID asks /dev/kvm for the CPUID it can give a guest. nil on any
// failure: no KVM here, or a kernel that answers differently.
func kvmSupportedCPUID() []cpuidEntry {
	f, err := os.OpenFile("/dev/kvm", os.O_RDWR|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil
	}
	defer f.Close()
	// struct kvm_cpuid2 { u32 nent; u32 padding; struct kvm_cpuid_entry2 entries[]; }
	// struct kvm_cpuid_entry2 { u32 function, index, flags, eax, ebx, ecx, edx, padding[3]; }
	const maxEntries, entrySize = 256, 40
	buf := make([]byte, 8+maxEntries*entrySize)
	binary.LittleEndian.PutUint32(buf, maxEntries)
	_, _, errno := unix.Syscall(unix.SYS_IOCTL, f.Fd(), kvmGetSupportedCPUID, uintptr(unsafe.Pointer(&buf[0])))
	runtime.KeepAlive(buf)
	if errno != 0 {
		log.Printf("[host-agent] KVM_GET_SUPPORTED_CPUID: %v (CPU features not reported)", errno)
		return nil
	}
	n := binary.LittleEndian.Uint32(buf)
	if n > maxEntries {
		return nil
	}
	return parseKVMCPUID(buf[8:], int(n))
}
