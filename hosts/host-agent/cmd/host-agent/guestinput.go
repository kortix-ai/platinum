package main

// Guest-to-host INPUT isolation (Linux-only glue; the rules and their
// verification live in internal/l2iso/guestinput.go, which also says why the
// chain exists and where every entry of its allowlist comes from).
//
// ensureGuestInput runs from verifyRuntimeCapabilities (startup + the 30s
// capability ticker), verify-first like ensureL2Isolation: on a healthy host it
// is one read and no transaction. It gates schedulability: a host that cannot
// prove its guests are fenced off from its own ports must not take sandboxes.
// That is safe to gate on for the same reason the cross-tenant drops are: the
// chain never depends on per-sandbox state, so it cannot take a guest off the
// network, only stop a guest reaching host services it was never meant to.
//
// Configuration, from the agent's process environment (systemd loads
// /etc/platinum/host.env into it via EnvironmentFile=). The values are read on
// every cycle, but from os.Getenv, so editing host.env changes nothing until the
// agent restarts:
//
//	PT_GUEST_INPUT=enforce|audit   unset = enforce. audit only counts
//	                               (c_guest_in) instead of dropping; there is
//	                               deliberately no "off".
//	PT_GUEST_HOST_TCP_PORTS=7470,5000
//	                               extra host TCP ports guests may open, for
//	                               deliberate host-local services (a colocated
//	                               CI cache, a registry mirror). Default empty.
//	PT_TCP_PORT_RANGE=20000-29999  the direct TCP exposure range the edge
//	                               listens in (ensure-direct-tcp-firewall.sh).

import (
	"bytes"
	"fmt"
	"log"
	"os"
	"strings"
	"sync"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/l2iso"
)

// guestInputStatus is the heartbeat's view.
type guestInputStatus struct {
	Mode     string   `json:"mode"`
	ExtraTCP []string `json:"extraTcp,omitempty"`
	// Skipped lists operator entries that did not parse and were left out.
	Skipped []string `json:"skipped,omitempty"`
	Tag     string   `json:"tag,omitempty"`
	Error   string   `json:"error,omitempty"`
}

var (
	guestInputMu      sync.Mutex
	guestInputCurrent guestInputStatus
	guestInputLogged  string
)

func guestInputSnapshot() guestInputStatus {
	guestInputMu.Lock()
	defer guestInputMu.Unlock()
	return guestInputCurrent
}

// guestInputConfig builds the chain's inputs from the environment and the
// ports this binary itself serves.
func guestInputConfig() (l2iso.GuestInput, []string) {
	raw := os.Getenv("PT_GUEST_INPUT")
	mode, ok := l2iso.ParseGuestInputMode(raw)
	var skipped []string
	if !ok {
		skipped = append(skipped, "PT_GUEST_INPUT="+raw)
	}
	extra, bad := l2iso.ParsePortList(os.Getenv("PT_GUEST_HOST_TCP_PORTS"))
	skipped = append(skipped, bad...)

	direct, bad := l2iso.ParsePortList(os.Getenv("PT_TCP_PORT_RANGE"))
	if len(direct) != 1 || len(bad) != 0 {
		if strings.TrimSpace(os.Getenv("PT_TCP_PORT_RANGE")) != "" {
			skipped = append(skipped, "PT_TCP_PORT_RANGE="+os.Getenv("PT_TCP_PORT_RANGE"))
		}
		direct = []string{l2iso.DefaultDirectTCPRange}
	}
	edge, _ := l2iso.ParsePortList("80,443," + direct[0])

	return l2iso.GuestInput{
		Mode:       mode,
		ProxyPort:  proxyPort,
		DNSPort:    dnsPort,
		CellS3Port: cellS3Port,
		EdgeTCP:    edge,
		ExtraTCP:   extra,

		BuildVMMirrorPort: buildVMMirrorPort(extra),
	}, skipped
}

// ensureGuestInput installs and verifies pt_guest_in. Returns an error only
// when the chain cannot be PROVEN present by read-back.
func ensureGuestInput() error {
	g, skipped := guestInputConfig()
	tag := l2iso.GuestInputTag(l2iso.GuestInputRules(g))
	st := guestInputStatus{Mode: string(g.Mode), ExtraTCP: g.ExtraTCP, Skipped: skipped, Tag: tag}
	err := applyGuestInput(g)
	if err != nil {
		st.Error = err.Error()
		if len(st.Error) > 240 {
			st.Error = st.Error[:240]
		}
	}
	guestInputMu.Lock()
	guestInputCurrent = st
	logKey := fmt.Sprintf("%s|%v|%v", tag, skipped, err != nil)
	changed := logKey != guestInputLogged
	guestInputLogged = logKey
	guestInputMu.Unlock()
	if changed {
		if len(skipped) > 0 {
			log.Printf("[host-agent] WARN guest input: ignored unparseable setting(s) %q", skipped)
		}
		if err == nil {
			log.Printf("[host-agent] guest input: chain inet %s %s live (mode=%s extra-tcp=%v tag=%q)",
				l2iso.FilterTable, l2iso.GuestInputChain, g.Mode, g.ExtraTCP, tag)
		}
	}
	return err
}

func applyGuestInput(g l2iso.GuestInput) error {
	doc := listTable("inet", l2iso.FilterTable)
	if l2iso.VerifyGuestInput(doc, g) == nil {
		return nil
	}
	if l2iso.GuestInputChainNeedsRebuild(doc) {
		log.Printf("[host-agent] guest input: chain inet %s %s has the wrong spec, recreating", l2iso.FilterTable, l2iso.GuestInputChain)
		if out, err := runNft("delete", "chain", "inet", l2iso.FilterTable, l2iso.GuestInputChain); err != nil {
			return fmt.Errorf("delete stale %s chain: %w: %s", l2iso.GuestInputChain, err, bytes.TrimSpace(out))
		}
	}
	if out, err := runNftScript(l2iso.GuestInputRuleset(g)); err != nil {
		return fmt.Errorf("apply guest input chain: %w: %s", err, bytes.TrimSpace(out))
	}
	if err := l2iso.VerifyGuestInput(listTable("inet", l2iso.FilterTable), g); err != nil {
		return fmt.Errorf("guest input chain not present after apply: %w", err)
	}
	return nil
}
