package main

import (
	"context"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/regionalcache"
)

// The liveset loop: once an hour, fetch the control plane's list of live
// chunks if it is newer than the one applied, stamp the store with it,
// re-rank what an aging list moved, and run one replication pass over the
// ring. Everything here only reorders eviction or copies chunks to peers; a
// failure at any step leaves the node serving exactly as before.

const (
	livesetEvery      = time.Hour
	livesetFirstDelay = 2 * time.Minute
	livesetFetchLimit = 30 * time.Minute
	replicationLimit  = 45 * time.Minute
	// A pass hashes every live object against the ring, so it runs when the
	// liveset or the ring changed, and otherwise only this often (to retry
	// what peers refused last time).
	replicationEvery = 6 * time.Hour
)

// peerConfig is the heartbeat's `peers`: the same ring payload hosts get.
type peerConfig struct {
	Version   int    `json:"version"`
	Region    string `json:"region"`
	Endpoints []struct {
		URL    string   `json:"url"`
		Weight float64  `json:"weight"`
		Pin    []string `json:"pin"`
	} `json:"endpoints"`
	Grant          string `json:"grant"`
	GrantExpiresAt string `json:"grantExpiresAt"`
}

func (c *controlPlaneConfig) adoptPeers(p *peerConfig, self string) {
	if c.peers == nil {
		return // built without a control plane (tests)
	}
	if p == nil || p.Version != 1 || len(p.Endpoints) == 0 || p.Grant == "" || self == "" {
		c.peers.ClearDynamic()
		return
	}
	wire := make([]regionalcache.DynamicWireEndpoint, 0, len(p.Endpoints))
	for _, e := range p.Endpoints {
		wire = append(wire, regionalcache.DynamicWireEndpoint{URL: e.URL, Weight: e.Weight, Pins: e.Pin})
	}
	endpoints, err := regionalcache.ParseDynamicEndpoints(wire)
	if err != nil {
		c.peers.ClearDynamic()
		return
	}
	expires, err := time.Parse(time.RFC3339, p.GrantExpiresAt)
	if err != nil {
		c.peers.ClearDynamic()
		return
	}
	if err := c.peers.Update(regionalcache.DynamicConfig{Endpoints: endpoints, Grant: p.Grant, GrantExpiresAt: expires, HostID: c.nodeID}); err != nil {
		c.peers.ClearDynamic()
		return
	}
	if u, err := url.Parse(strings.TrimRight(strings.TrimSpace(self), "/")); err == nil {
		canonical := u.String()
		c.self.Store(&canonical)
	}
}

func (c *controlPlaneConfig) runLiveset(ctx context.Context, store *regionalcache.Store) {
	timer := time.NewTimer(livesetFirstDelay)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
		}
		c.livesetOnce(ctx, store)
		timer.Reset(livesetEvery)
	}
}

func (c *controlPlaneConfig) livesetOnce(ctx context.Context, store *regionalcache.Store) {
	fctx, cancel := context.WithTimeout(ctx, livesetFetchLimit)
	applied, err := c.fetchAndApplyLiveset(fctx, store)
	cancel()
	if err != nil {
		log.Printf("cache-agent liveset: %v (keeping the previous one)", err)
	} else if applied != nil {
		log.Printf("cache-agent liveset applied: built_at=%s prefixes=%d checked=%d live=%d dead=%d dead_bytes=%d",
			applied.BuiltAt.Format(time.RFC3339), applied.Count, applied.Checked, applied.Live, applied.Dead, applied.DeadBytes)
	}
	store.RerankAll(ctx)
	self := ""
	if p := c.self.Load(); p != nil {
		self = *p
	}
	if c.peers == nil || self == "" {
		return
	}
	key := fmt.Sprintf("%d\x00%s\x00%s", store.LivesetEpoch(), self, c.peers.Topology())
	if key == c.lastReplKey && time.Since(c.lastReplAt) < replicationEvery {
		return
	}
	rctx, rcancel := context.WithTimeout(ctx, replicationLimit)
	res, err := store.Replicate(rctx, c.peers, self)
	rcancel()
	if err == nil {
		c.lastReplKey, c.lastReplAt = key, time.Now()
	}
	if res.Considered > 0 || err != nil {
		log.Printf("cache-agent replication: considered=%d already_held=%d copied=%d handed_off=%d failed=%d err=%v",
			res.Considered, res.AlreadyHeld, res.Copied, res.HandedOff, res.Failed, err)
	}
}

// fetchAndApplyLiveset returns nil, nil when the control plane has nothing
// newer than what this node applied.
func (c *controlPlaneConfig) fetchAndApplyLiveset(ctx context.Context, store *regionalcache.Store) (*regionalcache.LivesetResult, error) {
	endpoint := strings.TrimRight(c.base.String(), "/") + "/internal/cache-nodes/" + url.PathEscape(c.nodeID) +
		"/liveset?have=" + strconv.FormatUint(uint64(store.LivesetEpoch()), 10)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+c.key)
	// The heartbeat client's 5 s timeout bounds a whole request; this one
	// streams tens of megabytes, so the context bounds it instead.
	client := *c.client
	client.Timeout = 0
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	switch resp.StatusCode {
	case http.StatusOK:
	case http.StatusNotModified, http.StatusNotFound:
		return nil, nil
	default:
		return nil, fmt.Errorf("control plane returned %d", resp.StatusCode)
	}
	res, err := store.ApplyLiveset(ctx, resp.Body)
	if err != nil {
		return nil, err
	}
	return &res, nil
}
