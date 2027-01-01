package main

// Key failover: one placeholder, several credentials.
//
// A placeholder-mode binding can have FALLBACK bindings (the lease's
// fallbackFor / fallbackRank): further credentials for the same provider, in
// order. The guest knows only the first one's placeholder. Which credential
// that placeholder becomes is decided here, per request: the first key in order
// that is not cooling down.
//
// A key cools down when the provider says its ACCOUNT is out of credit or over a
// hard spend limit (keyExhausted). The request that learned it is sent again
// with the next key, if its body was kept (replayBody); otherwise the guest gets
// the provider's own answer and the next request uses the next key. An ordinary
// rate limit is not exhaustion: the client is told to wait, as always.
//
// Nothing here runs for a binding with no fallback.

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	// keyCooldown is how long an exhausted key is passed over. When it ends, one
	// request tries the key again, and is itself replayed if the key is still
	// out, so topping an account up takes effect within this time.
	keyCooldown = 10 * time.Minute
	// The request bytes kept for a replay: per request, per sandbox, and over
	// the whole host. Past any of them, the request goes out normally and just
	// cannot be replayed.
	replayBodyMax    = 16 << 20
	replaySandboxMax = 64 << 20
	replayBudgetMax  = 256 << 20
	// exhaustedBodyMax is the largest error body read to classify a response.
	exhaustedBodyMax = 64 << 10
	// keyEventsMax bounds the events waiting for the control plane.
	keyEventsMax = 256
)

// ── is this answer "the account is out"? ────────────────────────────────────

// providerError is the union of the fields the providers put in an error body.
type providerError struct {
	Error struct {
		Type    string          `json:"type"`
		Code    json.RawMessage `json:"code"` // a string (OpenAI) or a number (OpenRouter)
		Message string          `json:"message"`
		Details struct {
			ErrorCode string `json:"error_code"`
		} `json:"details"`
		Metadata struct {
			LimitSource string `json:"limit_source"`
		} `json:"metadata"`
	} `json:"error"`
}

// openaiExhaustedCodes are the error codes OpenAI documents for a spent account;
// each is a 429, the status of an ordinary rate limit too.
// https://platform.openai.com/docs/guides/error-codes
var openaiExhaustedCodes = []string{
	"insufficient_quota", "credit_balance_exhausted", "organization_spend_limit_exceeded",
	"project_spend_limit_exceeded", "api_key_spend_limit_exceeded", "organization_usage_limit_exceeded",
}

// mayBeExhausted is the cheap test made before a body is read.
func mayBeExhausted(status int) bool {
	switch status {
	case http.StatusBadRequest, http.StatusPaymentRequired, http.StatusForbidden, http.StatusTooManyRequests:
		return true
	}
	return false
}

// keyExhausted reports why a response means the key's account cannot pay for
// any request, or "". The reason is one of a fixed set, never origin bytes.
//
// Messages are matched as a PREFIX: an error that quotes the guest's request
// back does not begin with the provider's own sentence.
func keyExhausted(host string, status int, body []byte) string {
	if !mayBeExhausted(status) {
		return ""
	}
	var e providerError
	_ = json.Unmarshal(body, &e) // not JSON: only the status can decide
	code := strings.Trim(string(e.Error.Code), `"`)
	switch host {
	case "api.anthropic.com":
		// An empty balance is a 400 invalid_request_error told apart by its
		// message; a limit the customer set is the same shape; the tier's monthly
		// cap is a 429 with an error_code. docs: api/errors, api/rate-limits.
		switch {
		case status == http.StatusBadRequest && strings.HasPrefix(e.Error.Message, "Your credit balance is too low"):
			return "out_of_credit"
		case status == http.StatusBadRequest && (strings.HasPrefix(e.Error.Message, "You have reached your specified API usage limits") ||
			strings.HasPrefix(e.Error.Message, "You have reached your specified workspace API usage limits")):
			return "spend_limit"
		case status == http.StatusTooManyRequests && e.Error.Details.ErrorCode == "enforced_spend_limit_reached":
			return "spend_limit"
		}
	case "api.openai.com":
		if status == http.StatusTooManyRequests &&
			(e.Error.Type == "insufficient_quota" || slices.Contains(openaiExhaustedCodes, code)) {
			if strings.Contains(code, "limit") {
				return "spend_limit"
			}
			return "out_of_credit"
		}
	case "openrouter.ai":
		// https://openrouter.ai/docs/api/reference/limits
		switch src := e.Error.Metadata.LimitSource; {
		case src == "openrouter_in_flight_budget":
			return "" // clears by itself when running requests settle (Retry-After)
		case status == http.StatusForbidden && (src == "openrouter_key_limit" ||
			src == "openrouter_guardrail_budget" || src == "openrouter_workspace_budget"):
			return "spend_limit"
		}
	}
	// 402 Payment Required says it for every provider: Anthropic billing_error,
	// DeepSeek Insufficient Balance, OpenRouter credits.
	if status == http.StatusPaymentRequired {
		return "out_of_credit"
	}
	return ""
}

// ── which keys are cooling down, and which one a sandbox is on ──────────────

// keyEvent tells the control plane what happened to a key, on the next lease
// request. Ids only: never a value or a placeholder.
type keyEvent struct {
	SandboxID string `json:"sandboxId"`
	// Kind is "exhausted" (BindingID's account is out) or "switched" (the
	// sandbox's requests now use BindingID instead of FromBindingID).
	Kind            string `json:"kind"`
	BindingID       string `json:"bindingId"`
	FromBindingID   string `json:"fromBindingId,omitempty"`
	Reason          string `json:"reason,omitempty"`
	CooldownSeconds int    `json:"cooldownSeconds,omitempty"`
}

var keyStates = struct {
	sync.Mutex
	// cooling is keyed by secret and generation, so it is shared by every
	// sandbox on the host using the key, and a rotated key starts clean.
	cooling map[string]time.Time
	// inUse is sandbox -> first key's binding -> the binding now used in its
	// place. An entry exists only while that is not the first key itself.
	inUse  map[string]map[string]string
	events []keyEvent
}{cooling: map[string]time.Time{}, inUse: map[string]map[string]string{}}

func pushKeyEventLocked(e keyEvent) {
	if len(keyStates.events) >= keyEventsMax {
		keyStates.events = keyStates.events[1:]
	}
	keyStates.events = append(keyStates.events, e)
}

// markKeyExhausted starts k's cool-down. Only the first of several requests to
// find it out reports it.
func markKeyExhausted(sandboxID string, k *armedBinding, reason string) {
	now := time.Now()
	keyStates.Lock()
	defer keyStates.Unlock()
	already := now.Before(keyStates.cooling[k.keyID])
	for id, until := range keyStates.cooling {
		if !now.Before(until) {
			delete(keyStates.cooling, id)
		}
	}
	keyStates.cooling[k.keyID] = now.Add(keyCooldown)
	if !already {
		pushKeyEventLocked(keyEvent{SandboxID: sandboxID, Kind: "exhausted", BindingID: k.bindingID,
			Reason: reason, CooldownSeconds: int(keyCooldown / time.Second)})
	}
}

// noteKeyInUse records the key that served a request, and reports a change.
func noteKeyInUse(sandboxID string, s spentKey) {
	keyStates.Lock()
	defer keyStates.Unlock()
	first := s.first.bindingID
	was := keyStates.inUse[sandboxID][first]
	if was == "" {
		was = first
	}
	if was == s.key.bindingID {
		return
	}
	if s.key.bindingID == first {
		delete(keyStates.inUse[sandboxID], first)
		if len(keyStates.inUse[sandboxID]) == 0 {
			delete(keyStates.inUse, sandboxID)
		}
	} else {
		if keyStates.inUse[sandboxID] == nil {
			keyStates.inUse[sandboxID] = map[string]string{}
		}
		keyStates.inUse[sandboxID][first] = s.key.bindingID
	}
	pushKeyEventLocked(keyEvent{SandboxID: sandboxID, Kind: "switched", BindingID: s.key.bindingID, FromBindingID: was})
}

// keyFailoverForget drops a removed sandbox's entry.
func keyFailoverForget(sandboxID string) {
	keyStates.Lock()
	delete(keyStates.inUse, sandboxID)
	keyStates.Unlock()
}

// takeKeyEvents removes and returns the waiting events of these sandboxes.
func takeKeyEvents(sandboxIDs []string) []keyEvent {
	keyStates.Lock()
	defer keyStates.Unlock()
	var out, rest []keyEvent
	for _, e := range keyStates.events {
		if slices.Contains(sandboxIDs, e.SandboxID) {
			out = append(out, e)
		} else {
			rest = append(rest, e)
		}
	}
	keyStates.events = rest
	return out
}

// returnKeyEvents puts back events whose lease request failed.
func returnKeyEvents(events []keyEvent) {
	keyStates.Lock()
	defer keyStates.Unlock()
	all := append(append([]keyEvent(nil), events...), keyStates.events...)
	if n := len(all) - keyEventsMax; n > 0 {
		all = all[n:]
	}
	keyStates.events = all
}

// ── picking a key ───────────────────────────────────────────────────────────

// spentKey is one substitution: the binding whose placeholder the guest wrote,
// and the key that took its place.
type spentKey struct{ first, key *armedBinding }

// pickKey is the credential b's placeholder becomes in this header on this host:
// the first key in order that is neither cooling down nor already tried by this
// request. With every key cooling, the one that has waited longest, so an
// account topped up meanwhile is found. nil once this request has tried them all.
// Each key keeps its OWN allow list and header list.
func (a *armedSet) pickKey(b *armedBinding, header, host string) *armedBinding {
	if len(b.fallbacks) == 0 {
		return b
	}
	now := time.Now()
	var soonest *armedBinding
	var soonestAt time.Time
	keyStates.Lock()
	defer keyStates.Unlock()
	for _, k := range append([]*armedBinding{b}, b.fallbacks...) {
		if a.tried[k.keyID] || !k.headers[header] || !k.matches(host) {
			continue
		}
		until := keyStates.cooling[k.keyID]
		if !now.Before(until) {
			return k
		}
		if soonest == nil || until.Before(soonestAt) {
			soonest, soonestAt = k, until
		}
	}
	if len(a.tried) > 0 {
		return nil // a replay is only worth sending with a key believed good
	}
	return soonest
}

// credentialHeaders name a credential, or the account to bill, to the providers.
var credentialHeaders = []string{"Authorization", "X-Api-Key", "Api-Key", "Proxy-Authorization",
	"Openai-Organization", "Openai-Project"}

// failoverKey is the substitution req can fail over from: the only one made on
// it, of a binding with other keys, and the only credential it carries. The
// answer to a request that also carries a credential or an account of the
// guest's own may be about that one, and must not count against the key.
func (a *armedSet) failoverKey(req *http.Request) (spentKey, bool) {
	if a == nil || len(a.spent) != 1 || len(a.spent[0].first.fallbacks) == 0 {
		return spentKey{}, false
	}
	found := 0
	for _, name := range credentialHeaders {
		for _, v := range req.Header[name] {
			if scheme, rest, ok := strings.Cut(v, " "); ok && strings.EqualFold(scheme, "bearer") {
				v = strings.TrimSpace(rest)
			}
			if v != string(a.spent[0].key.value) {
				return spentKey{}, false
			}
			found++
		}
	}
	return a.spent[0], found == 1
}

// ── replaying a request ─────────────────────────────────────────────────────

// replayHeld counts the bytes kept, by sandbox and in all.
var replayHeld = struct {
	sync.Mutex
	total     int64
	bySandbox map[string]int64
}{bySandbox: map[string]int64{}}

// holdReplay changes a sandbox's count by n, or refuses when that passes a bound.
func holdReplay(sandboxID string, n int64) bool {
	replayHeld.Lock()
	defer replayHeld.Unlock()
	mine := replayHeld.bySandbox[sandboxID] + n
	if n > 0 && (mine > replaySandboxMax || replayHeld.total+n > replayBudgetMax) {
		return false
	}
	replayHeld.total += n
	if mine == 0 {
		delete(replayHeld.bySandbox, sandboxID)
	} else {
		replayHeld.bySandbox[sandboxID] = mine
	}
	return true
}

// replayBody passes a request body through and keeps a copy of it, until the
// copy would pass one of the two bounds.
type replayBody struct {
	sandboxID string

	src  io.ReadCloser
	buf  []byte
	over bool
}

func (r *replayBody) Read(p []byte) (int, error) {
	n, err := r.src.Read(p)
	if n > 0 && !r.over {
		r.keep(p[:n])
	}
	return n, err
}

func (r *replayBody) Close() error { return r.src.Close() }

func (r *replayBody) keep(p []byte) {
	if need := len(r.buf) + len(p); need > cap(r.buf) {
		grown := min(max(2*cap(r.buf), need, 4<<10), replayBodyMax)
		more := int64(grown - cap(r.buf))
		if need > replayBodyMax {
			r.release()
			return
		}
		if !holdReplay(r.sandboxID, more) {
			r.release()
			return
		}
		next := make([]byte, len(r.buf), grown)
		copy(next, r.buf)
		r.buf = next
	}
	r.buf = append(r.buf, p...)
}

// release drops the copy. Safe on nil and more than once.
func (r *replayBody) release() {
	if r == nil {
		return
	}
	holdReplay(r.sandboxID, -int64(cap(r.buf)))
	r.buf, r.over = nil, true
}

// keepForReplay makes req replayable and returns the copy to release.
func keepForReplay(sandboxID string, req *http.Request) *replayBody {
	if req.Body == nil || req.Body == http.NoBody {
		return &replayBody{}
	}
	r := &replayBody{sandboxID: sandboxID, src: req.Body, over: len(req.Trailer) > 0}
	req.Body = r
	return r
}

// rewind points req at the copy of its body. False when there is none.
func (r *replayBody) rewind(req *http.Request) bool {
	if r == nil || r.over {
		return false
	}
	if r.src != nil {
		req.Body = io.NopCloser(bytes.NewReader(r.buf))
	}
	return true
}

// readExhausted classifies resp and leaves its body readable. whole is whether
// all of the body is now in memory, so resp outlives its connection.
func readExhausted(host string, resp *http.Response) (reason string, whole bool) {
	if !mayBeExhausted(resp.StatusCode) || resp.Body == nil {
		return "", false
	}
	head, err := io.ReadAll(io.LimitReader(resp.Body, exhaustedBodyMax+1))
	whole = err == nil && len(head) <= exhaustedBodyMax
	if whole {
		resp.Body = io.NopCloser(bytes.NewReader(head))
	} else {
		rest := io.Reader(resp.Body)
		if err != nil {
			rest = errReader{err}
		}
		resp.Body = struct {
			io.Reader
			io.Closer
		}{io.MultiReader(bytes.NewReader(head), rest), resp.Body}
	}
	return keyExhausted(host, resp.StatusCode, head), whole
}

type errReader struct{ err error }

func (e errReader) Read([]byte) (int, error) { return 0, e.err }

// failOver looks at the answer to a request that spent a key with fallbacks.
// While the answer is that the key is out, it marks the key and asks `again` to
// send the request with the next one; each key is tried at most once. It returns
// the answer for the guest: the last one received, whatever it says.
//
// again sends the request on a new connection with the keys in `tried` ruled
// out, and returns the substitution it made.
func failOver(ent *proxyEntry, host string, resp *http.Response, used spentKey,
	again func(tried map[string]bool) (*http.Response, spentKey, error)) *http.Response {
	tried := map[string]bool{}
	for {
		reason, whole := readExhausted(host, resp)
		if reason == "" {
			noteKeyInUse(ent.sandboxID, used)
			return resp
		}
		markKeyExhausted(ent.sandboxID, used.key, reason)
		tried[used.key.keyID] = true
		if !whole {
			return resp
		}
		next, key, err := again(tried)
		if err != nil {
			// Fixed shapes only: err can quote origin bytes.
			detail := "the request could not be sent again"
			if errors.Is(err, errNoReplay) {
				detail = err.Error()
			}
			secretLog("%s: key %s is exhausted (%s); %s", ent.sandboxID, used.key.bindingID, reason, detail)
			return resp
		}
		secretLog("%s: key %s is exhausted (%s); sent the request again with %s",
			ent.sandboxID, used.key.bindingID, reason, key.key.bindingID)
		resp, used = next, key
	}
}

// errNoReplay is every reason a request is not sent again that is not a failure.
var errNoReplay = errors.New("not replayed")

func noReplay(why string) error { return fmt.Errorf("%w: %s", errNoReplay, why) }

// hasFallbacks reports whether any binding of the set has more than one key.
func (a *armedSet) hasFallbacks() bool {
	if a == nil {
		return false
	}
	for _, b := range a.byPlaceholder {
		if len(b.fallbacks) > 0 {
			return true
		}
	}
	return false
}
