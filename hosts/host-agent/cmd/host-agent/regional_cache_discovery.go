package main

import (
	"fmt"
	"strings"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/regionalcache"
)

type regionalCacheHeartbeatConfig struct {
	Version   int    `json:"version"`
	Region    string `json:"region"`
	Endpoints []struct {
		URL    string  `json:"url"`
		Weight float64 `json:"weight"`
		// Pin is the endpoint's accepted SPKI set (hex sha256 of
		// SubjectPublicKeyInfo), reported at register and stored on
		// cache_nodes.metadata.spkiPin. A JSON array, not a single string,
		// so a key rotation can ship old+new together and this host's 5s
		// topology cache never has to reject a node mid-rotation.
		Pin []string `json:"pin"`
	} `json:"endpoints"`
	Grant          string `json:"grant"`
	GrantExpiresAt string `json:"grantExpiresAt"`
}

func applyRegionalCacheHeartbeat(manager *regionalcache.Manager, httpConfig regionalcache.Config, hostID, hostRegion string, wire regionalCacheHeartbeatConfig) error {
	if manager == nil {
		return fmt.Errorf("manager is nil")
	}
	if wire.Version != 1 {
		return fmt.Errorf("unsupported topology version %d", wire.Version)
	}
	if strings.TrimSpace(wire.Region) != strings.TrimSpace(hostRegion) {
		return fmt.Errorf("region mismatch")
	}
	if len(wire.Endpoints) == 0 {
		// This is how the control plane turns L2 off for this host
		// (hosts.regional_cache_enabled=false, or the region has no ready
		// nodes) — sent as an explicit empty array, never omitted, so
		// ClearDynamic fires on this very heartbeat instead of waiting up to
		// 45s for the old grant to expire on its own (see main.go's grant
		// retention comment).
		manager.ClearDynamic()
		return nil
	}
	wireEndpoints := make([]regionalcache.DynamicWireEndpoint, 0, len(wire.Endpoints))
	for _, endpoint := range wire.Endpoints {
		wireEndpoints = append(wireEndpoints, regionalcache.DynamicWireEndpoint{
			URL: endpoint.URL, Weight: endpoint.Weight, Pins: endpoint.Pin,
		})
	}
	endpoints, err := regionalcache.ParseDynamicEndpoints(wireEndpoints)
	if err != nil {
		return err
	}
	expires, err := time.Parse(time.RFC3339, wire.GrantExpiresAt)
	if err != nil {
		return fmt.Errorf("invalid grant expiry: %w", err)
	}
	return manager.Update(regionalcache.DynamicConfig{
		Endpoints: endpoints, Grant: wire.Grant, GrantExpiresAt: expires,
		HostID: hostID, HTTPClientConfig: &httpConfig,
	})
}
