package main

import "sync"

// backupStagingLocks serialises the sandbox.backup staging path PER SANDBOX.
//
// THE BUG IT CLOSES — prod node-1 (host_64C819JXWMPWYE3FKG4AESPMMQ),
// 2026-08-29. The control plane queued TWO sandbox.backup commands for the
// SAME sandbox 69 seconds apart. Backup N's cleanup defer unlinked
// backups/<id>.meta.json while backup N+1 was already mid-tar on the identical
// path, and the operator got:
//
//	tar: <sbx>.meta.json: Cannot stat: No such file or directory
//
// Only meta.json failed, and that is diagnosis rather than luck: tar stats its
// members lazily, so the multi-GB rootfs and the output archive survived the
// unlink as already-open fds, while the one member tar had not reached yet was
// simply gone by the time it looked.
//
// NOTHING IN THE AGENT DEFENDED AGAINST THIS. Every staging path under
// dataRoot/backups — <id>.rootfs.ext4, <id>.meta.json, <id>.tar.zst — is keyed
// on the SANDBOX id and nothing else, while the agent's only duplicate-execution
// guard, inflightCmds, is keyed on the COMMAND id. Two command rows for one
// sandbox are two distinct keys there, so inflightCmds admits both and they
// collide on disk. The exposure window is also far wider than the work: the
// cleanup defer runs at handle()'s RETURN, which is after the completion POST's
// retry loop (4 attempts, 30s deadline each), so backup N can still be unlinking
// files minutes after its own tar finished.
//
// WHY A MUTEX AND NOT PER-COMMAND STAGING DIRECTORIES. There is exactly one
// host-agent process per host, so the only actors that can ever touch these
// paths concurrently are goroutines of THIS process — which makes an in-process
// lock a complete answer, not a partial one. Giving each command its own
// directory would look tidier and would break three verified consumers of the
// current flat, sandbox-keyed layout:
//
//  1. backupStagingSweep (backup_staging_sweep.go) skips directories outright
//     (`if e.IsDir() { continue }`) and derives its entire jaildir/S3 safety
//     proof from the sandbox id parsed out of the `<id>.<suffix>` FILE name. A
//     per-command directory orphaned by a roll's SIGKILL — the exact leak that
//     sweep exists for, found on prod 2026-08-21 as a 27 GB clone eight days
//     stale — would be invisible to it: a multi-GB leak nothing ever reclaims.
//  2. removeSandboxLocalArtifacts removes backups/<id>.tar.zst by exact path.
//  3. sandbox.restore_from_backup downloads into that same exact path.
//
// ACROSS AN AGENT RESTART there is no surviving concurrent actor to lock
// against — the lock is in-memory and the racing goroutine died with the
// process — and none is needed: stale staging files are truncated by the next
// backup writing the same paths, and the sweep's 6h grace plus its
// "jaildir intact OR S3 object exists" proof reclaims the true orphans.
//
// BLOCKING Lock, NOT TryLock-and-fail. A refused duplicate has to go somewhere:
// as a command failure it pages (the FROZEN/benign classification cannot help
// here, the message is not a capture refusal), and as a silent success it drops
// a backup on the floor. The wait costs nothing worth having — duplicate
// dispatch for one sandbox is rare, and the queue is bounded by ONE completion
// cycle of the backup ahead.
//
// LOCK ORDER, for anyone adding a fourth lock to this path: this is taken
// BEFORE acquireArchiveSlot() and never after. Queueing on a per-sandbox lock
// while holding one of archiveGate's two host-wide slots would let a single
// sandbox's duplicate command block every OTHER sandbox's backup and archive on
// the host — turning a per-sandbox collision into a host-wide stall.
var backupStagingLocks sync.Map // sandboxID -> *sync.Mutex

// getBackupStagingLock returns the staging mutex for one sandbox, creating it on
// first use. Same shape as getSnapUploadLock / getSnapStagingLock in pause.go:
// entries are never deleted, which is deliberate — a *sync.Mutex is 8 bytes, a
// host tops out in the low hundreds of sandboxes, and deleting a key that a
// waiter still holds a pointer to would hand the next caller a DIFFERENT mutex
// and silently un-serialise the very race this closes.
func getBackupStagingLock(sandboxID string) *sync.Mutex {
	mu, _ := backupStagingLocks.LoadOrStore(sandboxID, &sync.Mutex{})
	return mu.(*sync.Mutex)
}
