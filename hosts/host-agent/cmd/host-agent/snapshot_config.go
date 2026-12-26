package main

import (
	"encoding/json"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
)

// rewriteSnapConfigForRestore patches a CH snapshot config.json for restore:
//   - memory.mergeable → false (CH v52 rejects mergeable+shared with
//     InvalidSharedMemoryWithMergeable; legacy stop-snaps from v51 host-
//     agents had mergeable=true baked in, which would fail every restore
//     until rewritten)
//   - fs device: DROPPED entirely (fs → null).
//   - net[].host_mac: DROPPED when PT_CH_PRIVDROP=1 (ch_privdrop.go).
//   - NIC + guest disk rate_limiter_config → this host's PT_VM_* limits
//     (vm_ratelimit.go): set when on, lifted when off, untouched on a device
//     that has none while off.
//   - the root disk file's direct field → flags.root_disk_direct
//     (root_disk_direct.go): set before the first heartbeat is left as is.
//
// Why drop the fs device: snapshots taken by older agents can carry a
// vhost-user-fs device, and CH v52's `--restore` BLOCKS its api-socket HTTP
// thread while it restores that device (the backend handshake against a
// daemon that no longer exists never completes), so api.sock never becomes
// pingable and the resume fails. Proven on node-1 2026-07-08 by an A/B restore
// of the SAME stop-snap: with the fs device the api was never pingable in
// 10 s; with it stripped the api answered in 27 ms and the guest vsock in
// 58 ms. The agent no longer attaches any fs device, so dropping it makes
// every restore identical to the cold-boot topology. A snapshot that never had
// an fs device is a no-op.
//
// The NIC's and guest disks' rate limiters are set to lim: the caller passes
// vmRateLimitsFor(sandboxID), the host flags with the sandbox's own disk
// numbers when its org has them (vm_disklimits.go).
//
// Atomic via tmp + rename. Idempotent.
func rewriteSnapConfigForRestore(cfgPath string, lim vmRateLimits) error {
	dir, base := filepath.Dir(cfgPath), filepath.Base(cfgPath)
	rf, err := openRegularInJail(dir, base, uint64(os.O_RDONLY), 0)
	if err != nil {
		return fmt.Errorf("read: %w", err)
	}
	b, err := io.ReadAll(io.LimitReader(rf, 4<<20))
	rf.Close()
	if err != nil {
		return fmt.Errorf("read: %w", err)
	}
	var c map[string]any
	if err := json.Unmarshal(b, &c); err != nil {
		return fmt.Errorf("parse: %w", err)
	}
	if mem, ok := c["memory"].(map[string]any); ok {
		mem["mergeable"] = false
	}
	delete(c, "fs")
	if chPrivDropEnabled() {
		// The recreated TAP has a new kernel MAC; setting the snapshot's old
		// host_mac back needs CAP_NET_ADMIN, which the dropped CH lacks.
		stripNetHostMAC(c)
	}
	if applyVMRateLimitsToSnapConfig(c, lim) {
		log.Printf("[host-agent] restore config %s: rate limits %s", cfgPath, lim)
	}
	// The root disk file's I/O mode as the flag says now (root_disk_direct.go).
	applyRootDiskDirectToSnapConfig(c)
	out, err := json.Marshal(c)
	if err != nil {
		return fmt.Errorf("encode: %w", err)
	}
	tmpFile, err := os.CreateTemp(dir, ".config-*.tmp")
	if err != nil {
		return fmt.Errorf("write tmp: %w", err)
	}
	tmp := tmpFile.Name()
	if err := tmpFile.Chmod(0o600); err != nil {
		tmpFile.Close()
		_ = os.Remove(tmp)
		return fmt.Errorf("chmod tmp: %w", err)
	}
	if _, err := tmpFile.Write(out); err != nil {
		tmpFile.Close()
		_ = os.Remove(tmp)
		return fmt.Errorf("write tmp: %w", err)
	}
	if err := tmpFile.Close(); err != nil {
		_ = os.Remove(tmp)
		return fmt.Errorf("close tmp: %w", err)
	}
	if err := os.Rename(tmp, cfgPath); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}
