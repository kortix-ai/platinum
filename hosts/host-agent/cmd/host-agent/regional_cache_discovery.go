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
	endpoints := make([]regionalcache.Endpoint, 0, len(wire.Endpoints))
	for _, endpoint := range wire.Endpoints {
		endpoints = append(endpoints, regionalcache.Endpoint{URL: endpoint.URL, Weight: endpoint.Weight})
	}
	if err := regionalcache.ValidateDynamicEndpoints(endpoints); err != nil {
		return err
	}
	if len(endpoints) == 0 {
		manager.ClearDynamic()
		return nil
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
