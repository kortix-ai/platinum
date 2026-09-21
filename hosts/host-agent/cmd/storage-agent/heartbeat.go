package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
)

// The shape the CONTROL PLANE mints, which is the only shape that exists: a
// node id is `snode_` + a ULID, allocated when the enrollment token is minted
// and stamped into the URL of every heartbeat. This agent and the installer
// both spelled it `stor_` and neither had ever seen a real one — the installer
// refused the id in the register response, AFTER register had consumed the
// one-time token and created the node row, which is the single worst place in
// the flow to disagree about a name.
//
// Validated at all because it goes straight into a URL path.
var storageNodeIDPattern = regexp.MustCompile(`^snode_[A-Za-z0-9_-]{8,80}$`)

var (
	errHeartbeatInvalid   = errors.New("authenticated control-plane heartbeat is invalid")
	errCredentialRejected = errors.New("control-plane rejected storage-node credential")
)

type controlPlane struct {
	base    *url.URL
	nodeID  string
	key     string
	client  *http.Client
	proxy   *proxy
	store   *store
	guard   *storageGuard
	refusal func() string

	now                       func() time.Time
	interval, failClosedAfter time.Duration

	lastGuardError string
	lastGeneration int64
}

func newControlPlane(cfg *config, p *proxy, s *store, guard *storageGuard) (*controlPlane, error) {
	base, err := validateControlPlaneURL(cfg.controlPlaneURL)
	if err != nil {
		return nil, err
	}
	return &controlPlane{
		base: base, nodeID: cfg.nodeID, key: cfg.nodeKey, proxy: p, store: s, guard: guard,
		client:   &http.Client{Timeout: 5 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }},
		now:      time.Now,
		interval: 5 * time.Second, failClosedAfter: 30 * time.Second,
	}, nil
}

func validateControlPlaneURL(raw string) (*url.URL, error) {
	u, err := url.Parse(strings.TrimRight(raw, "/"))
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") || u.User != nil || u.RawQuery != "" || u.Fragment != "" || (u.Path != "" && u.Path != "/") {
		return nil, errors.New("PT_STORAGE_CONTROL_PLANE_URL must be an http(s) origin without credentials, path, query, or fragment")
	}
	if u.Scheme == "http" {
		// The SAME rule the installer's validate_control_plane_url applies, and
		// the same one this agent applies to its own listen address: plaintext
		// is allowed exactly where the traffic cannot leave a private path —
		// loopback, RFC1918, the 100.64.0.0/10 range the tailnet uses, or a
		// ULA. Anything routable on the public internet must be https.
		//
		// This used to be loopback-only, which is stricter than the installer
		// that writes the value. The result was an install that completed,
		// registered, wrote its unit and then crash-looped on the first line
		// of the agent it had just installed, because a tailnet control plane
		// is exactly what this fleet has.
		//
		// PRODUCTION GAP, unchanged and worth restating: http over a tailnet is
		// encrypted in transit by WireGuard but does not AUTHENTICATE the
		// control plane to this node. A production control plane serves https.
		ip := net.ParseIP(strings.ToLower(strings.TrimSuffix(u.Hostname(), ".")))
		if ip == nil || !isPrivateListenIP(ip) {
			return nil, errors.New("plain HTTP control plane must name a literal private address (loopback, RFC1918, 100.64.0.0/10 or a ULA); use HTTPS for every routable control plane")
		}
		if !ip.IsLoopback() {
			log.Printf("storage-agent WARNING: control plane %s is plain HTTP over a private network; it is encrypted by the tailnet but NOT authenticated to this node", u.Host)
		}
	}
	return u, nil
}

// run is the control channel. The HEARTBEAT RESPONSE, not a separate API,
// carries capacity changes, generation bumps and the drain directive.
//
// A control plane this node cannot reach is not an outage. Losing it means only
// that nobody can vouch for the generation any more, so the cache is bypassed
// and this node becomes the transparent proxy it was in front of. Reads keep
// working; they simply stop being accelerated.
func (c *controlPlane) run(ctx context.Context) {
	ticker := time.NewTicker(c.interval)
	defer ticker.Stop()
	lastSuccess := time.Time{}
	beat := func() {
		err := c.heartbeat(ctx)
		if err == nil {
			lastSuccess = c.now()
			return
		}
		log.Printf("storage-agent control-plane heartbeat failed: %v", err)
		if errors.Is(err, errCredentialRejected) || errors.Is(err, errHeartbeatInvalid) ||
			lastSuccess.IsZero() || c.now().Sub(lastSuccess) >= c.failClosedAfter {
			if changed, previous := c.store.SetGeneration(0); changed {
				log.Printf("storage-agent cache bypassed: generation %d is no longer vouched for", previous)
			}
		}
	}
	beat()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			beat()
		}
	}
}

// heartbeatBody is built as a plain map and every optional field is OMITTED
// when it has no value rather than sent as null. PR #759 shipped a `.strict()`
// heartbeat schema on the control plane and a single field the agent did not
// send turned every beat in the fleet into a 400; the lesson on this side is to
// send a body whose optional half can be absent without changing its meaning,
// and on the other side never to reject a beat for a field it did not expect.
func (c *controlPlane) heartbeatBody() map[string]any {
	st := c.store.Stats()
	m := &c.proxy.metrics
	body := map[string]any{
		"agent_version": agentVersion,
		// The data service this node runs IS this binary, so the two versions
		// are the same string. It is sent anyway because the control plane
		// stores service_version separately and the admin panel prints it: a
		// node that never sent one showed `service —` forever, which reads
		// like a node running nothing rather than a field nobody filled.
		"service_version": agentVersion,
		"capacity_bytes":  st.CapacityBytes,
		"used_bytes":      st.UsedBytes,
		"object_count":    st.Entries,
		"free_bytes":      st.FreeBytes,
		"min_free_bytes":  st.MinFreeBytes,
		// Inodes are 0 on a filesystem that does not account them, which the
		// control plane reads as unknown rather than exhausted.
		"filesystem_free_inodes":  st.FreeInodes,
		"filesystem_total_inodes": st.TotalInodes,
		"hit_count":               m.hits.Load(),
		"miss_count":              m.misses.Load(),
		"bypass_count":            m.bypass.Load(),
		"passthrough_count":       m.passThrough.Load(),
		"revalidation_count":      m.revalidations.Load(),
		"admitted_count":          m.admitted.Load(),
		"admission_refused_count": m.admitRefused.Load(),
		"error_count":             m.errors.Load() + m.upstreamFail.Load(),
		"unauthorized_count":      m.unauthorized.Load(),
		"eviction_count":          st.Evictions,
		// Cached bodies discarded because their content digest did not match.
		// Non-zero means this node's disk is returning bytes it was not given.
		"integrity_failure_count": st.IntegrityFailures,
		// The generation this node is ACTUALLY serving under. 0 means it is
		// serving nothing from cache and proxying everything, which is the
		// state a control plane needs to be able to tell apart from a node
		// that is simply idle.
		"cache_generation": st.Generation,
		"disk_healthy":     st.DiskHealthy,
		"draining":         c.proxy.Draining(),
	}
	if st.TotalBytes > 0 {
		body["filesystem_total_bytes"] = st.TotalBytes
	}
	if st.AdmissionOff != "" {
		// Named so an operator can tell a node that stopped CACHING from a node
		// that stopped answering. This node never does the latter.
		body["serve_refusal"] = st.AdmissionOff
	}
	if st.LastDiskError != "" {
		body["last_disk_error"] = st.LastDiskError
	}
	if c.guard.armed() {
		body["storage_guard_mount"] = c.guard.mount
	}
	return body
}

func (c *controlPlane) heartbeat(ctx context.Context) error {
	c.store.refreshFilesystem()
	guardErr := ""
	if err := c.guard.verify(); err != nil {
		guardErr = err.Error()
		if runes := []rune(guardErr); len(runes) > 500 {
			guardErr = string(runes[:500])
		}
	}
	if guardErr != c.lastGuardError {
		if guardErr == "" {
			log.Printf("storage-agent storage check passed; caching re-enabled")
			c.store.DisableAdmission("")
		} else {
			// Not a reason to stop answering. The node keeps proxying; it just
			// stops writing to a filesystem it can no longer prove is its own.
			log.Printf("storage-agent disabling cache admission and purging: %s", guardErr)
			c.store.DisableAdmission(guardErr)
			c.store.Purge()
		}
		c.lastGuardError = guardErr
	}

	body := c.heartbeatBody()
	if guardErr != "" {
		body["storage_guard_error"] = guardErr
		body["serve_refusal"] = guardErr
	}
	raw, err := json.Marshal(body)
	if err != nil {
		return err
	}
	endpoint := strings.TrimRight(c.base.String(), "/") + "/internal/storage-nodes/" + url.PathEscape(c.nodeID) + "/heartbeat"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+c.key)
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	payload, err := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	if err != nil {
		return err
	}
	if resp.StatusCode != http.StatusOK {
		if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
			return fmt.Errorf("%w: status=%d", errCredentialRejected, resp.StatusCode)
		}
		return fmt.Errorf("control plane returned %d", resp.StatusCode)
	}
	return c.applyDirective(payload)
}

// applyDirective decodes the control channel. Every field is a pointer and an
// unknown field is ignored: a control plane that learns to send something new
// must never be able to turn a node dark, and a field this agent has not
// learned yet is not an error.
func (c *controlPlane) applyDirective(payload []byte) error {
	var decoded struct {
		CacheGeneration *int64 `json:"cache_generation"`
		CapacityBytes   *int64 `json:"capacity_bytes"`
		Drain           *bool  `json:"drain"`
	}
	if err := json.Unmarshal(payload, &decoded); err != nil {
		return fmt.Errorf("%w: %v", errHeartbeatInvalid, err)
	}

	// Drain and capacity are applied FIRST, and unconditionally.
	//
	// They used to sit after the generation check, which returned early when
	// the response named no generation — so a control plane that did not send
	// `cache_generation` could not drain a node or change its budget either.
	// One missing field took the whole control channel down rather than the
	// one directive it belonged to. These three directives are independent and
	// are now applied independently: a response this agent cannot fully
	// understand must still be able to say "stop serving".
	if decoded.Drain != nil {
		c.proxy.SetDraining(*decoded.Drain)
		if *decoded.Drain {
			c.store.DisableAdmission("node is draining")
		} else if c.store.AdmissionDisabledReason() == "node is draining" {
			c.store.DisableAdmission("")
		}
	}
	if decoded.CapacityBytes != nil {
		c.store.AdoptCapacity(*decoded.CapacityBytes)
	}

	if decoded.CacheGeneration == nil {
		// A response that names no generation cannot vouch for a cached body.
		// Bypass rather than guess. Still an error, because it means the
		// control plane is older than this agent and the node is running as a
		// plain proxy — that has to be visible in the log, not silent.
		if changed, previous := c.store.SetGeneration(0); changed {
			log.Printf("storage-agent cache bypassed: control plane sent no generation (was %d)", previous)
		}
		return fmt.Errorf("%w: response omitted cache_generation", errHeartbeatInvalid)
	}
	generation := *decoded.CacheGeneration
	if generation < 0 {
		generation = 0
	}
	if changed, previous := c.store.SetGeneration(generation); changed {
		if previous > 0 && generation < previous {
			log.Printf("storage-agent cache generation REGRESSED %d -> %d; whole cache retired", previous, generation)
		} else {
			log.Printf("storage-agent cache generation %d -> %d; whole cache retired", previous, generation)
		}
	}
	return nil
}
