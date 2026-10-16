package main

import (
	"fmt"
	"strconv"
	"strings"
	"testing"
)

// fakeInputChain stands in for nft: `list chain ... input` answers with
// listing/listErr, and every other call is recorded and succeeds.
func fakeInputChain(t *testing.T, listing string, listErr error) *[]string {
	t.Helper()
	old := runNft
	var cmds []string
	runNft = func(args ...string) ([]byte, error) {
		joined := strings.Join(args, " ")
		if joined == "list chain inet platinum_filter input" {
			return []byte(listing), listErr
		}
		cmds = append(cmds, joined)
		return nil, nil
	}
	t.Cleanup(func() { runNft = old })
	return &cmds
}

// A host installed by host-install.sh has no input chain. Inbound is not
// filtered there, so there is nothing to open, and the domain-allowlist and
// cell-storage spawns must go ahead rather than fail on the insert.
func TestInputRulesSkipAHostWithNoInputChain(t *testing.T) {
	missing := "Error: No such file or directory\nlist chain inet platinum_filter input\n                                ^^^^^"
	for name, ensure := range map[string]func() error{"proxy": ensureProxyInput, "cell s3": ensureCellS3Input} {
		cmds := fakeInputChain(t, missing, fmt.Errorf("exit status 1"))
		if err := ensure(); err != nil {
			t.Fatalf("%s: a host with no input chain refused the port: %v", name, err)
		}
		if len(*cmds) != 0 {
			t.Fatalf("%s: touched nft on a host with no input chain: %v", name, *cmds)
		}
	}
}

// With the bootstrap ruleset's input chain (ending in a drop) the rule still
// goes in, and only once.
func TestInputRulesOpenThePortOnAFilteredHost(t *testing.T) {
	chain := "table inet platinum_filter {\n\tchain input {\n\t\tct state new drop\n\t}\n}"
	for name, c := range map[string]struct {
		ensure func() error
		port   int
	}{"proxy": {ensureProxyInput, proxyPort}, "cell s3": {ensureCellS3Input, cellS3Port}} {
		cmds := fakeInputChain(t, chain, nil)
		if err := c.ensure(); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if len(*cmds) != 1 || !strings.Contains((*cmds)[0], "insert rule inet platinum_filter input") ||
			!strings.Contains((*cmds)[0], "dport "+strconv.Itoa(c.port)) {
			t.Fatalf("%s: want one insert for port %d, got %v", name, c.port, *cmds)
		}
		open := strings.Replace(chain, "ct state new drop", "tcp dport "+strconv.Itoa(c.port)+" ct state new accept\n\t\tct state new drop", 1)
		cmds = fakeInputChain(t, open, nil)
		if err := c.ensure(); err != nil || len(*cmds) != 0 {
			t.Fatalf("%s: re-inserted an existing rule: err=%v cmds=%v", name, err, *cmds)
		}
	}
}

// Any other list failure is not proof the host is unfiltered: the insert is
// still attempted, so a broken nft surfaces instead of silently passing.
func TestInputRulesStillTryWhenListingFailsOtherwise(t *testing.T) {
	cmds := fakeInputChain(t, "Error: Operation not permitted", fmt.Errorf("exit status 1"))
	if err := ensureProxyInput(); err != nil {
		t.Fatal(err)
	}
	if len(*cmds) != 1 {
		t.Fatalf("want the insert attempted, got %v", *cmds)
	}
}
