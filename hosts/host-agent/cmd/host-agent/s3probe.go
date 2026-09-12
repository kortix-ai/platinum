package main

import (
	"context"
	"fmt"
	"log"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/s3"
)

// Whether this host's S3 credentials have been PROVEN to read the namespaces a
// materialize needs. Starts false and is only ever set by the probe.
var s3Readable atomic.Bool

// How often to retry after a failed probe. Only runs while broken, so a fixed
// IAM grant or a corrected host.env heals the host without a restart — which
// matters because the usual cause is a credential copied in at install time.
const s3ProbeRetryInterval = 60 * time.Second

// s3CapabilityForBeat is what the heartbeat advertises as `s3Configured`.
//
// It used to be `client != nil && materializer != nil`, i.e. "the constructor
// ran". That is not a capability, it is a config parse — and the control plane
// spends it as one: migration.ts picks the fast fetch_snap path on it, and the
// dead-host recovery in sandboxes.ts dispatches fetch_snap to whichever target
// it selects. Advertising a host whose credentials are known-refused sends a
// migration or a recovery to a machine that will fail the fetch, and
// migration.ts notes cross-DC rsync is not a usable fallback on this fleet.
//
// So a DISPROVEN reader is not advertised. Note the asymmetry: nothing here
// flips a proven-good host back to false at runtime. A transient S3 blip would
// otherwise divert an in-flight migration to a fallback that does not exist,
// and the warmer's own failures already report the runtime case.
func s3CapabilityForBeat(haveClient, haveMaterializer, readable bool) bool {
	return haveClient && haveMaterializer && readable
}

// probeS3Readable proves the credentials at boot, says exactly what it proved,
// and keeps retrying in the background while they are broken.
func probeS3Readable(c *s3.Client, cfg s3.Config) {
	attempt := func() bool {
		res, err := c.ProbeRead(context.Background())
		if err == nil {
			s3Readable.Store(true)
			log.Printf("[host-agent] s3: enabled bucket=%s endpoint=%s region=%s prefix=%q (chunked-template materializer + warmer ready — %s)",
				cfg.Bucket, cfg.Endpoint, cfg.Region, cfg.Prefix, res.Summary())
			return true
		}
		s3Readable.Store(false)
		log.Printf("[host-agent] s3: DEGRADED bucket=%s endpoint=%s prefix=%q — credentials are set but CANNOT READ: %v (%s)",
			cfg.Bucket, cfg.Endpoint, cfg.Prefix, err, res.Summary())
		log.Printf("[host-agent] s3: NOT advertising s3Configured — this host cannot materialize a template built elsewhere, " +
			"cannot receive a cross-host migration, and cannot be a recovery target. Check PT_S3_* in /etc/platinum/host.env")
		return false
	}
	if attempt() {
		return
	}
	captureErr(fmt.Errorf("s3 credentials configured but unreadable (%s/%s)", cfg.Bucket, cfg.Prefix),
		"s3-probe", map[string]string{"host": hostID, "bucket": cfg.Bucket, "prefix": cfg.Prefix})
	go func() {
		defer guard("s3-probe-retry")
		for range time.Tick(s3ProbeRetryInterval) {
			if attempt() {
				log.Printf("[host-agent] s3: read access recovered — advertising s3Configured again")
				return
			}
		}
	}()
}
