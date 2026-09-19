// Command ptlixfs mounts a Lix volume, served by the lixvold daemon, as a
// POSIX filesystem.
//
// EXPERIMENTAL. This is an evaluation backend, not a replacement for the
// production data path. Read hosts/ptlixfs/README.md before using it for
// anything you care about: several POSIX guarantees cannot be provided on top
// of Lix and are refused with an errno rather than faked.
//
//	ptlixfs -mountpoint /mnt/data \
//	        -daemon-url http://127.0.0.1:3094 \
//	        -token-file /etc/platinum/lixvol.token \
//	        -org org_123 -volume vol_456
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/ptlixfs/client"
	ptfs "github.com/kortix-ai/platinum/hosts/ptlixfs/fs"
)

func main() {
	var (
		mountpoint = flag.String("mountpoint", "", "directory to mount the volume on (required)")
		daemonURL  = flag.String("daemon-url", client.DefaultDaemonURL, "base URL of the lixvold daemon")
		tokenFile  = flag.String("token-file", "", "file containing the lixvold bearer token (required; the token is never accepted on the command line)")
		org        = flag.String("org", "", "organization id (required)")
		volume     = flag.String("volume", "", "volume id (required)")
		allowOther = flag.Bool("allow-other", false, "allow users other than the mounter to access the mount (needs user_allow_other in /etc/fuse.conf)")
		debug      = flag.Bool("debug", false, "log every FUSE operation")

		cacheBytes   = flag.Int64("read-cache-bytes", 256<<20, "byte cap for the whole-file read cache of closed files; 0 disables")
		quotaBytes   = flag.Int64("quota-bytes", 0, "statfs total size to report when the daemon reports no quota; 0 means report used==total")
		quotaInodes  = flag.Int64("quota-inodes", 0, "statfs inode total to report when the daemon reports no quota")
		uid          = flag.Int("uid", os.Getuid(), "default owner uid for objects with no sidecar record")
		gid          = flag.Int("gid", os.Getgid(), "default owner gid for objects with no sidecar record")
		maxFileBytes = flag.Int64("max-file-bytes", ptfs.DefaultMaxFileBytes,
			"hard ceiling on a single file, enforced before any byte is sent. A file larger "+
				"than the volume can hold cannot be written at all, so it is refused with "+
				"EFBIG early rather than after a wasted whole-file transfer. -1 disables it.")
		maxVolumeBytes = flag.Int64("max-volume-bytes", ptfs.DefaultMaxVolumeBytes,
			"capacity reported by statfs, clamping the daemon's configured quota. The Lix "+
				"engine refuses every commit once a volume holds ~64 MiB, so reporting the "+
				"quota would promise space that does not exist. -1 reports the quota as-is.")
		opTimeout = flag.Duration("op-timeout", 2*time.Minute, "timeout for one lixvold call (a whole-file PUT of a large file is legitimately slow)")
		metaDeb   = flag.Duration("meta-debounce", 250*time.Millisecond, "quiet period before the sidecar is written back")
		metaMax   = flag.Duration("meta-max-delay", 2*time.Second, "hard deadline for a pending sidecar write-back")
		attempts  = flag.Int("retry-attempts", 4, "total attempts for a retryable lixvold failure")

		strictRename = flag.Bool("strict-rename", false,
			"refuse a directory rename with EOPNOTSUPP instead of emulating it as N "+
				"single-file moves. Lix cannot express an atomic directory rename; without "+
				"this flag ptlixfs provides the capability and logs that it is not atomic.")

		nodeLocalLocks = flag.Bool("node-local-locks", false,
			"UNSAFE ACROSS HOSTS: let this kernel service flock/fcntl locally. "+
				"Such a lock is invisible to every other host sharing the volume, so two "+
				"hosts will both 'hold' it. Off by default; without it, locking fails with ENOSYS.")
	)
	flag.Parse()

	logger := log.New(os.Stderr, "ptlixfs: ", log.LstdFlags|log.Lmsgprefix)

	if *mountpoint == "" || *tokenFile == "" || *org == "" || *volume == "" {
		flag.Usage()
		logger.Fatal("-mountpoint, -token-file, -org and -volume are all required")
	}
	fi, err := os.Stat(*mountpoint)
	if err != nil {
		logger.Fatalf("mountpoint %s: %v", *mountpoint, err)
	}
	if !fi.IsDir() {
		logger.Fatalf("mountpoint %s is not a directory", *mountpoint)
	}

	token, err := readToken(*tokenFile)
	if err != nil {
		logger.Fatalf("token: %v", err)
	}

	cl, err := client.New(client.Config{
		BaseURL:     *daemonURL,
		Token:       token,
		OrgID:       *org,
		VolumeID:    *volume,
		MaxAttempts: *attempts,
		Logf:        logger.Printf,
	})
	if err != nil {
		logger.Fatalf("client: %v", err)
	}

	// Fail fast and loudly if the daemon is not there, rather than mounting a
	// filesystem that EIOs on every operation.
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	info, err := cl.Volume(ctx)
	cancel()
	if err != nil {
		logger.Fatalf("lixvold %s org=%s volume=%s is not reachable: %v", *daemonURL, *org, *volume, err)
	}
	logger.Printf("volume %s: usage=%d bytes objects=%d head=%s",
		info.VolumeID, info.UsageBytes, info.ObjectCount, info.HeadCommitID)

	vol, err := ptfs.NewVolume(ptfs.Options{
		Mountpoint:      *mountpoint,
		Client:          cl,
		AllowOther:      *allowOther,
		Debug:           *debug,
		ReadCacheBytes:  *cacheBytes,
		NodeLocalLocks:  *nodeLocalLocks,
		StrictRename:    *strictRename,
		DefaultUID:      uint32(*uid),
		DefaultGID:      uint32(*gid),
		DefaultFileMode: 0o644,
		DefaultDirMode:  0o755,
		MetaDebounce:    *metaDeb,
		MetaMaxDelay:    *metaMax,
		QuotaBytes:      *quotaBytes,
		QuotaInodes:     *quotaInodes,
		MaxFileBytes:    *maxFileBytes,
		MaxVolumeBytes:  *maxVolumeBytes,
		OpTimeout:       *opTimeout,
		Logger:          logger,
	})
	if err != nil {
		logger.Fatalf("filesystem: %v", err)
	}

	if err := vol.Mount(); err != nil {
		logger.Fatalf("mount %s: %v", *mountpoint, err)
	}
	logger.Printf("mounted %s (org=%s volume=%s)", *mountpoint, *org, *volume)
	logger.Printf("write model: buffer-on-open, whole-file PUT on flush. " +
		"One flush costs O(filesize) on the wire. flock/fcntl return ENOSYS. " +
		"mmap(MAP_SHARED) write-back is not coherent with other hosts. See README.md.")

	sig := make(chan os.Signal, 2)
	signal.Notify(sig, os.Interrupt, syscall.SIGTERM)
	go func() {
		s := <-sig
		logger.Printf("received %v, unmounting", s)
		if err := vol.Unmount(); err != nil {
			logger.Printf("unmount: %v", err)
		}
	}()

	vol.Wait()
	// One last sidecar flush in case the unmount came from fusermount -u
	// rather than from our signal handler.
	if err := vol.Unmount(); err != nil && !isAlreadyUnmounted(err) {
		logger.Printf("teardown: %v", err)
	}
	logger.Printf("unmounted %s", *mountpoint)
}

// readToken loads the bearer token from a file. It is never taken from a flag
// or an environment variable that would show up in `ps` or in a process dump,
// and it is never logged.
func readToken(path string) (string, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	tok := strings.TrimSpace(string(b))
	if tok == "" {
		return "", fmt.Errorf("%s is empty", path)
	}
	if st, err := os.Stat(path); err == nil && st.Mode().Perm()&0o077 != 0 {
		// Warn, do not fail: the caller may be running in a container where
		// the file is owned by root and read by root.
		log.Printf("ptlixfs: warning: %s is group/world readable (mode %04o)", path, st.Mode().Perm())
	}
	return tok, nil
}

func isAlreadyUnmounted(err error) bool {
	return errors.Is(err, syscall.EINVAL) || errors.Is(err, syscall.ENOENT) ||
		strings.Contains(err.Error(), "not mounted")
}
