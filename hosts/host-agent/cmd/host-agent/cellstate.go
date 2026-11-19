package main

// Each running cell's own view of itself, for the admin Workers view
// (apps/api/src/cellStates.ts). celld serves it as /state on the guest's
// internal listener, which only this host can reach, so the host reads it for
// every cell it runs and sends a summary every PT_CELL_STATE_INTERVAL_S
// (default 30, 0 = off). Best-effort: a cell that does not answer is reported
// as such, and a failed post waits for the next tick.

import (
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"strconv"
	"sync"
	"time"
)

// celldState is the part of celld 0.6's /state the summary keeps. An older
// celld lacks fields, which read as zero; its empty version says so.
type celldState struct {
	Deployment struct {
		Version  string            `json:"version"`
		Draining []json.RawMessage `json:"draining"`
	} `json:"deployment"`
	OwnedCells        int               `json:"owned_cells"`
	Residents         []json.RawMessage `json:"residents"`
	Activating        int               `json:"activating"`
	Restoring         int               `json:"restoring"`
	CapacityWaiting   int               `json:"capacity_waiting"`
	ActivationWaiting int               `json:"activation_waiting"`
	Rebalanced        int               `json:"rebalanced"`
	RebalanceFailed   int               `json:"rebalance_failed"`
	HandedOff         int               `json:"handed_off"`
	HandoffFailed     int               `json:"handoff_failed"`
	RSSBytes          int64             `json:"rss_bytes"`
	NodeLoad          struct {
		CPUx100        int  `json:"cpu_percent_x100"`
		Pressured      bool `json:"pressured"`
		HostWebsockets int  `json:"host_websockets"`
		OpenFDs        int  `json:"open_fds"`
		ShedCells      int  `json:"shed_cells"`
		Weight         int  `json:"placement_weight"`
	} `json:"node_load"`
}

func summarizeCelldState(raw []byte) (map[string]any, error) {
	var s celldState
	if err := json.Unmarshal(raw, &s); err != nil {
		return nil, err
	}
	n := s.NodeLoad
	// The guest's celld chose this string. The control plane takes 200
	// characters, and before 2026-11-18 one longer value failed the whole host's
	// report every tick; cut it here too.
	version := s.Deployment.Version
	if len(version) > 200 {
		version = version[:200]
	}
	return map[string]any{
		"version": version, "draining": len(s.Deployment.Draining),
		"owned": s.OwnedCells, "residents": len(s.Residents),
		"activating": s.Activating, "restoring": s.Restoring, "waiting": s.CapacityWaiting + s.ActivationWaiting,
		"rebalanced": s.Rebalanced, "rebalanceFailed": s.RebalanceFailed,
		"handedOff": s.HandedOff, "handoffFailed": s.HandoffFailed, "shed": n.ShedCells,
		"rssBytes": s.RSSBytes, "cpuPct": float64(n.CPUx100) / 100, "pressured": n.Pressured,
		"websockets": n.HostWebsockets, "openFds": n.OpenFDs, "weight": n.Weight,
	}, nil
}

var cellStateClient = &http.Client{Timeout: 3 * time.Second}

// cellStatePort is celld's internal listener (celld-boot.sh CELLD_INT_BASE_PORT).
// A variable only so a test can point the poller at a fake celld.
var cellStatePort = "8090"

func readCellState(sandboxID, guestIP string) (map[string]any, error) {
	req, err := http.NewRequest(http.MethodGet, "http://"+net.JoinHostPort(guestIP, cellStatePort)+"/state", nil)
	if err != nil {
		return nil, err
	}
	// A patched celld answers /state only with the cell's operator token
	// (cell_operator.go); a stock one ignores the header.
	tok, err := cellOperatorToken(sandboxID)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+tok)
	resp, err := cellStateClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("celld /state answered HTTP %d", resp.StatusCode)
	}
	// residents lists every resident cell; 8 MiB is ~100k of them.
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if err != nil {
		return nil, err
	}
	return summarizeCelldState(raw)
}

func cellStateLoop() {
	secs, err := strconv.Atoi(os.Getenv("PT_CELL_STATE_INTERVAL_S"))
	if err != nil {
		secs = 30
	}
	if secs <= 0 {
		return
	}
	reported := 0
	for range time.Tick(time.Duration(secs) * time.Second) {
		reported = reportCellStates(reported)
	}
}

// reportCellStates posts one summary per running cell and returns how many it
// sent. An empty report still goes out once after a non-empty one, so the
// control plane drops the rows of cells this host no longer runs.
func reportCellStates(last int) int {
	ips := map[string]string{}
	cellS3Mu.RLock()
	for id, c := range cellS3BySandbox {
		if c.GuestIP != "" {
			ips[id] = c.GuestIP
		}
	}
	cellS3Mu.RUnlock()
	// The token goes only to an address this sandbox's LIVE VM holds. An
	// identity can outlive its VM (a death the agent did not order), and guest
	// addresses are recycled: the next microVM given the address could listen on
	// :8090 and read the cell's operator token, which never rotates
	// (2026-11-18 review). A cell with no live VM here is not reported.
	vmsMu.Lock()
	for id, ip := range ips {
		if v, ok := vms[id]; !ok || v == nil || v.ip != ip {
			delete(ips, id)
		}
	}
	vmsMu.Unlock()
	if len(ips) == 0 && last == 0 {
		return 0
	}
	var mu sync.Mutex
	var wg sync.WaitGroup
	sem := make(chan struct{}, 16)
	cells := make([]map[string]any, 0, len(ips))
	for id, ip := range ips {
		wg.Add(1)
		sem <- struct{}{}
		go func(id, ip string) {
			defer func() { <-sem; wg.Done() }()
			c := map[string]any{"id": id, "ok": true}
			if s, err := readCellState(id, ip); err != nil {
				c["ok"], c["error"] = false, err.Error()
			} else {
				c["state"] = s
			}
			mu.Lock()
			cells = append(cells, c)
			mu.Unlock()
		}(id, ip)
	}
	wg.Wait()
	if _, err := cpPostStatus("/internal/hosts/"+hostID+"/cell-state", map[string]any{"cells": cells}, nil, 15*time.Second); err != nil {
		log.Printf("[cellstate] WARN report of %d cell(s) failed: %v", len(cells), err)
		return last
	}
	return len(cells)
}
