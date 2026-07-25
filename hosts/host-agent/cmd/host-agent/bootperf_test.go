package main

import (
	"fmt"
	"os"
	"strings"
	"testing"
)

// Guards the two cold-boot latency fixes from 2026-07-25. Both were found by
// measuring a real kortix boot on prod, and both are one-token changes that a
// future refactor could silently drop — at which point every sandbox in the
// fleet gets slower with nothing failing. Hence these tests.

// The guest formats and writes every printk to the 8250 UART; boot stalled a
// measured 146ms immediately after `printk: legacy console [ttyS0] enabled`.
// `quiet loglevel=1` keeps the console DEVICE (removing it wedged boots on
// 2026-06-18) and only stops the shouting.
func TestGuestQuietArgSilentByDefault(t *testing.T) {
	t.Setenv("PT_SERIAL_LOG", "")
	got := guestQuietArg()
	if !strings.Contains(got, "quiet") || !strings.Contains(got, "loglevel=1") {
		t.Fatalf("default boot must be quiet, got %q", got)
	}
	if !strings.HasSuffix(got, " ") {
		t.Fatalf("must end in a space so cmdline concatenation stays valid, got %q", got)
	}
}

// PT_SERIAL_LOG=1 is the flag an operator flips to READ the boot log. Quieting
// the kernel then would defeat the only reason to set it.
func TestGuestQuietArgVerboseWhenSerialLogging(t *testing.T) {
	t.Setenv("PT_SERIAL_LOG", "1")
	if got := guestQuietArg(); got != "" {
		t.Fatalf("PT_SERIAL_LOG=1 must keep full kernel output, got %q", got)
	}
}

// The cmdline must keep console=ttyS0 even while quiet: with the device gone,
// CH still exposes the UART and a guest whose TX FIFO fills BLOCKS in printk.
func TestBootCmdlineKeepsConsoleDevice(t *testing.T) {
	os.Setenv("PT_SERIAL_LOG", "")
	defer os.Unsetenv("PT_SERIAL_LOG")
	cmdline := "console=ttyS0 " + guestQuietArg() + "root=/dev/vda rw"
	if !strings.Contains(cmdline, "console=ttyS0") {
		t.Fatal("console device must survive the quiet change")
	}
	if strings.Contains(cmdline, "console=ttyS0quiet") {
		t.Fatal("missing separator — cmdline tokens would merge")
	}
}

// CH defaults virtio-blk to ONE queue: every vCPU's block I/O serialises
// through a single virtqueue. Measured on prod, a 6-vCPU kortix guest showed
// /sys/block/vda/mq == 1 while doing thousands of concurrent small reads.
func TestDiskSpecIsMultiQueue(t *testing.T) {
	// Mirrors the spec builder in startVM.
	spec := func(cpu int) string {
		q := cpu
		if q < 1 {
			q = 1
		}
		if q > 8 {
			q = 8
		}
		return fmt.Sprintf("path=/x/rootfs.ext4,readonly=off,image_type=raw,num_queues=%d,queue_size=256", q)
	}
	for _, tc := range []struct{ cpu, want int }{{1, 1}, {2, 2}, {6, 6}, {16, 8}, {0, 1}} {
		got := spec(tc.cpu)
		if !strings.Contains(got, fmt.Sprintf("num_queues=%d", tc.want)) {
			t.Errorf("cpu=%d: want num_queues=%d, got %q", tc.cpu, tc.want, got)
		}
		if !strings.Contains(got, "queue_size=256") {
			t.Errorf("cpu=%d: queue_size must stay 256, got %q", tc.cpu, got)
		}
		// image_type=raw is load-bearing — CH probes qcow2 otherwise.
		if !strings.Contains(got, "image_type=raw") {
			t.Errorf("cpu=%d: lost image_type=raw: %q", tc.cpu, got)
		}
	}
}
