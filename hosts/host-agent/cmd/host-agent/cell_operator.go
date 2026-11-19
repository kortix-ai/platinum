package main

// celld's operator token — the credential the internal listener's operator
// routes require on a patched celld (CELLD_OPERATOR_TOKEN).
//
// celld's internal listener serves the peer protocol AND an operator API that
// upstream does not authenticate: /state (every resident cell's scope),
// /do/<scope> (any ordinary Durable Object, past the Worker's own routing),
// /cell, /evict, POST /shutdown, /reload, /rebalance. celld's answer is "a
// trusted private network", and on Platinum that network is the fleet's peer
// pairs plus the host. It does not cover the node itself: measured on celld
// 0.6.3 (2026-11-13), a Worker's own fetch("http://127.0.0.1:<internal>/state")
// answers 200, and /do/<scope> from the same fetch returns any object's state.
// One SSRF in a Worker — an agent fetching a URL it was handed — is every
// user's Durable Object and a shutdown switch.
//
// The patched celld (infra/celld/fork) gates those routes on this token when
// CELLD_OPERATOR_TOKEN is set; a stock celld ignores the variable and starts
// as before (checked on 0.6.2 and 0.6.3), so handing it to every cell is safe
// whatever binary a template pins. Worker code cannot read the node's
// environment, so the token is out of its reach; the host and the guest's own
// stop script are the only callers that hold it.
//
// DERIVED, like the storage credential and for the same reason: the agent
// restarts on every deploy while cells keep running, and a derived token needs
// no per-sandbox secret on disk to stay valid across that. A distinct label
// keeps it unrelated to the storage keys derived from the same host secret.

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
)

func cellOperatorToken(sandboxID string) (string, error) {
	if sandboxID == "" {
		return "", fmt.Errorf("cell operator token: no sandbox")
	}
	secret, err := cellS3HostSecret()
	if err != nil {
		return "", err
	}
	h := hmac.New(sha256.New, secret)
	h.Write([]byte("celld-operator"))
	h.Write([]byte{0})
	h.Write([]byte(sandboxID))
	return hex.EncodeToString(h.Sum(nil)), nil
}
