package egresspolicy

import (
	"net/http"
	"strings"
)

// Deciding WHICH host a request is for.
//
// This lives in the pure package rather than inline in the proxy because it is
// the load-bearing step of every HTTP-side decision — the allow/deny check, the
// transform lookup and the upstream dial all key on its answer — and because it
// has three ways to be wrong that are only visible in tests:
//
//	1. Absolute-form request lines. A proxy-aware client may send
//	   "GET http://host/path HTTP/1.1", which carries a SECOND host alongside
//	   the Host header. Both are attacker-controlled. Trusting one while
//	   filtering on the other is the classic proxy request-smuggling primitive.
//	2. Port suffixes and userinfo. "example.com:8080" and "example.com" are the
//	   same host for policy purposes; "evil.com@example.com" is not.
//	3. Anything that is not a hostname at all. The value becomes a lookup key,
//	   a dial target and a TLS ServerName, so it gets the same validation an
//	   operator-supplied domain does.

// RequestHost returns the policy-relevant hostname for a request, or "" if
// there is no single unambiguous answer.
//
// Returning "" is a REFUSAL, not a default: the caller treats an empty host as
// "no hostname available", which under a domain allow-list means denied.
func RequestHost(req *http.Request) string {
	h := req.Host
	if req.URL != nil && req.URL.Host != "" {
		// Absolute form. If the two disagree there is no safe way to pick one —
		// whichever we filter on, the origin may act on the other.
		if h != "" && !strings.EqualFold(StripPort(h), StripPort(req.URL.Host)) {
			return ""
		}
		h = req.URL.Host
	}
	// Userinfo never appears in a Host header and is not part of the authority
	// for policy purposes; a value carrying one is malformed, not normalizable.
	if strings.Contains(h, "@") {
		return ""
	}
	n, err := NormalizeDomain(StripPort(h))
	if err != nil {
		return ""
	}
	return n
}

// StripPort removes a trailing ":port" from an authority, leaving IPv6 literals
// (which are bracketed) intact.
func StripPort(h string) string {
	h = strings.TrimSpace(h)
	if i := strings.LastIndexByte(h, ':'); i > 0 && !strings.Contains(h[i:], "]") {
		return h[:i]
	}
	return h
}

// ApplyTransform writes a rule's headers onto a request.
//
// Set, never Add: a transform is an assertion about the request, and two
// conflicting values for one name is not one — it is also how header-splitting
// bugs get in. Every name and value here already passed Parse's validation, so
// no value can contain CR or LF.
func ApplyTransform(h http.Header, headers map[string]string) {
	for k, v := range headers {
		h.Set(k, v)
	}
}
