package main

// Key failover through pumpHTTP: the guest sends ONE placeholder, and a fake
// provider that knows which accounts are out decides what happens. Assertions
// are on the keys the provider read off its socket and on what the guest got.

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
)

const (
	foHost = "api.anthropic.com"
	// The body Anthropic sends for an empty balance: a 400, not a 402.
	foNoCredit = `{"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."},"request_id":"req_1"}`
)

func resetKeyStates(t *testing.T) {
	t.Helper()
	reset := func() {
		keyStates.Lock()
		keyStates.cooling, keyStates.inUse, keyStates.events = map[string]time.Time{}, map[string]map[string]string{}, nil
		keyStates.Unlock()
	}
	reset()
	t.Cleanup(reset)
}

// foProvider answers 200 to a key in good standing and answers[key] otherwise.
type foProvider struct {
	mu      sync.Mutex
	answers map[string]string // key -> whole response head+body
	calls   []string          // "key body" in order
}

func (p *foProvider) set(key, resp string) {
	p.mu.Lock()
	p.answers[key] = resp
	p.mu.Unlock()
}

func (p *foProvider) take() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	c := p.calls
	p.calls = nil
	return c
}

func foResp(status int, hdr, body string) string {
	return fmt.Sprintf("HTTP/1.1 %d X\r\n%sContent-Length: %d\r\n\r\n%s", status, hdr, len(body), body)
}

// foRig arms one sandbox with keys k1..kn behind a single placeholder.
func foRig(t *testing.T, id, ip string, n int) (*armedRig, *foProvider, string) {
	t.Helper()
	resetKeyStates(t)
	first := secPlaceholder(id + "-1")
	var views []SecretBindingView
	var values []string
	for i := 1; i <= n; i++ {
		v := secPlaceholderView(secPlaceholder(fmt.Sprintf("%s-%d", id, i)), []string{foHost}, []string{"authorization", "x-api-key"})
		v.BindingID, v.SecretID = fmt.Sprintf("sb_%d", i), fmt.Sprintf("sec_%s_%d", id, i)
		if i > 1 {
			v.FallbackFor, v.FallbackRank = first, i-1
		}
		// Given last to first: the order must come from the rank.
		views = append([]SecretBindingView{v}, views...)
		values = append([]string{fmt.Sprintf("sk-ant-key-%d", i)}, values...)
	}
	ent := secPlaceholderSandbox(t, id, ip, views, values)
	p := &foProvider{answers: map[string]string{}}
	origin := newSecOrigin(t, func(_ int, req *http.Request, _ *bufio.Reader, c net.Conn) bool {
		body, _ := io.ReadAll(req.Body)
		key := req.Header.Get("X-Api-Key")
		p.mu.Lock()
		p.calls = append(p.calls, key+" "+string(body))
		resp := p.answers[key]
		p.mu.Unlock()
		if resp == "" {
			resp = foResp(200, "", "hello from "+key)
		}
		_, _ = io.WriteString(c, resp)
		return true
	})
	return startArmedRig(t, ent, foHost, origin, egresspolicy.VerdictAllowByDomain), p, first
}

func foPost(t *testing.T, rig *armedRig, ph string, body io.Reader) (int, string) {
	t.Helper()
	req, _ := http.NewRequest(http.MethodPost, "/v1/messages", body)
	req.Host = foHost
	req.Header.Set("X-Api-Key", ph)
	go func() { _ = req.Write(rig.guest) }() // net.Pipe: the proxy may answer before it reads all
	resp := rig.read(t, req)
	return resp.StatusCode, readBody(t, resp)
}

func foEvents() (out []string) {
	for _, e := range takeKeyEvents([]string{"sbx_fo"}) {
		out = append(out, strings.TrimSpace(fmt.Sprintf("%s %s %s%s", e.Kind, e.BindingID, e.FromBindingID, e.Reason)))
	}
	return out
}

func wantEq(t *testing.T, what string, got, want any) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%s:\n got %v\nwant %v", what, got, want)
	}
}

func wantNothingHeld(t *testing.T) {
	t.Helper()
	replayHeld.Lock()
	defer replayHeld.Unlock()
	if replayHeld.total != 0 || len(replayHeld.bySandbox) != 0 {
		t.Fatalf("replay copies still held: %d bytes, %v", replayHeld.total, replayHeld.bySandbox)
	}
}

// The provider may be judging a credential or an account the guest named itself:
// the org's key must not be blamed, nor the next one tried.
func TestKeyFailoverIgnoresAnswersAboutTheGuestsOwnCredential(t *testing.T) {
	for name, hdr := range map[string][2]string{
		"own key":     {"Authorization", "Bearer sk-own-and-empty"},
		"own project": {"OpenAI-Project", "proj_over_its_limit"},
	} {
		rig, p, ph := foRig(t, "sbx_fo", "10.42.11.5", 2)
		p.set("sk-ant-key-1", foResp(400, "", foNoCredit))
		req := rig.send(t, http.MethodPost, "/v1/messages", foHost, http.Header{"X-Api-Key": {ph}, hdr[0]: {hdr[1]}})
		resp := rig.read(t, req)
		_ = readBody(t, resp)
		wantEq(t, name+": status", resp.StatusCode, 400)
		wantEq(t, name+": calls", p.take(), []string{"sk-ant-key-1 "})
		wantEq(t, name+": events", len(foEvents()), 0)
	}
}

func TestReplayCopiesAreBoundedPerSandbox(t *testing.T) {
	if !holdReplay("sbx_a", replaySandboxMax) || holdReplay("sbx_a", 1) {
		t.Fatal("one sandbox is not held to its own bound")
	}
	if !holdReplay("sbx_b", replayBodyMax) {
		t.Fatal("one sandbox used up another's share")
	}
	holdReplay("sbx_a", -replaySandboxMax)
	holdReplay("sbx_b", -replayBodyMax)
	wantNothingHeld(t)
}

func TestKeyFailoverSendsTheSameRequestWithTheNextKey(t *testing.T) {
	rig, p, ph := foRig(t, "sbx_fo", "10.42.11.1", 3)
	p.set("sk-ant-key-1", foResp(400, "", foNoCredit))

	// The guest sees one ordinary answer; the provider saw both keys and the
	// same body. The scrubber still hides the key that answered.
	code, body := foPost(t, rig, ph, strings.NewReader("prompt"))
	wantEq(t, "status", code, 200)
	wantEq(t, "guest body", body, "hello from "+scrubToken)
	wantEq(t, "provider calls", p.take(), []string{"sk-ant-key-1 prompt", "sk-ant-key-2 prompt"})
	wantEq(t, "events", foEvents(), []string{"exhausted sb_1 out_of_credit", "switched sb_2 sb_1"})

	// While key 1 cools down nothing is wasted on it. A chunked body replays too.
	foPost(t, rig, ph, struct{ io.Reader }{strings.NewReader("again")})
	wantEq(t, "provider calls while cooling", p.take(), []string{"sk-ant-key-2 again"})
	p.set("sk-ant-key-2", foResp(429, "", `{"type":"error","error":{"type":"rate_limit_error","details":{"error_code":"enforced_spend_limit_reached"}}}`))
	code, _ = foPost(t, rig, ph, struct{ io.Reader }{strings.NewReader("chunky")})
	wantEq(t, "status", code, 200)
	wantEq(t, "provider calls", p.take(), []string{"sk-ant-key-2 chunky", "sk-ant-key-3 chunky"})
	wantEq(t, "events", foEvents(), []string{"exhausted sb_2 spend_limit", "switched sb_3 sb_2"})

	// Every key out: the guest gets the provider's own answer, once, and the
	// proxy does not walk the whole list again on each request.
	p.set("sk-ant-key-3", foResp(400, "", foNoCredit))
	code, body = foPost(t, rig, ph, strings.NewReader("last"))
	wantEq(t, "status", code, 400)
	wantEq(t, "guest body", body, foNoCredit)
	p.take()
	foPost(t, rig, ph, strings.NewReader("more"))
	wantEq(t, "calls with every key out", len(p.take()), 1)

	// Topped up and past the cool-down, the first key is used again.
	foEvents()
	p.set("sk-ant-key-1", "")
	keyStates.Lock()
	keyStates.cooling = map[string]time.Time{}
	keyStates.Unlock()
	foPost(t, rig, ph, strings.NewReader("back"))
	wantEq(t, "provider calls", p.take(), []string{"sk-ant-key-1 back"})
	wantEq(t, "events", foEvents(), []string{"switched sb_1 sb_3"})
	wantNothingHeld(t)
}

func TestKeyFailoverLeavesOtherAnswersAlone(t *testing.T) {
	rig, p, ph := foRig(t, "sbx_fo", "10.42.11.2", 2)
	for name, resp := range map[string]string{
		"rate limit":   foResp(429, "Retry-After: 30\r\n", `{"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}`),
		"bad request":  foResp(400, "", `{"type":"error","error":{"type":"invalid_request_error","message":"model: Your credit balance is too low"}}`),
		"bad key":      foResp(401, "", `{"type":"error","error":{"type":"authentication_error"}}`),
		"overloaded":   foResp(529, "", `{"type":"error","error":{"type":"overloaded_error"}}`),
		"long refusal": foResp(403, "", strings.Repeat("x", exhaustedBodyMax*2)),
	} {
		p.set("sk-ant-key-1", resp)
		_, body := foPost(t, rig, ph, strings.NewReader("p"))
		wantEq(t, name+": calls", p.take(), []string{"sk-ant-key-1 p"})
		wantEq(t, name+": body", body, resp[strings.Index(resp, "\r\n\r\n")+4:])
	}
	wantEq(t, "events", len(foEvents()), 0)
}

// A body past the bound is delivered but not kept: that request fails with the
// provider's answer, and the next one is already on the second key.
func TestKeyFailoverBodyTooLargeSwitchesTheNextRequest(t *testing.T) {
	rig, p, ph := foRig(t, "sbx_fo", "10.42.11.3", 2)
	p.set("sk-ant-key-1", foResp(400, "", foNoCredit))
	code, _ := foPost(t, rig, ph, bytes.NewReader(make([]byte, replayBodyMax+1)))
	wantEq(t, "status", code, 400)
	wantEq(t, "calls", len(p.take()), 1)
	code, _ = foPost(t, rig, ph, strings.NewReader("small"))
	wantEq(t, "status", code, 200)
	wantEq(t, "provider calls", p.take(), []string{"sk-ant-key-2 small"})
	wantNothingHeld(t)
}

// One key behaves as before: the provider's answer, no second request, no event.
func TestSingleKeyIsNeverRetried(t *testing.T) {
	rig, p, ph := foRig(t, "sbx_fo", "10.42.11.4", 1)
	p.set("sk-ant-key-1", foResp(400, "", foNoCredit))
	for range 2 {
		code, body := foPost(t, rig, ph, strings.NewReader("p"))
		wantEq(t, "status", code, 400)
		wantEq(t, "body", body, foNoCredit)
		wantEq(t, "calls", p.take(), []string{"sk-ant-key-1 p"})
	}
	wantEq(t, "events", len(foEvents()), 0)
}

func TestKeyExhaustedPerProvider(t *testing.T) {
	for _, c := range []struct {
		host   string
		status int
		body   string
		want   string
	}{
		{foHost, 400, foNoCredit, "out_of_credit"},
		{foHost, 402, `{"type":"error","error":{"type":"billing_error"}}`, "out_of_credit"},
		{foHost, 400, `{"error":{"message":"You have reached your specified API usage limits. You will regain access on 2026-11-01 at 00:00 UTC."}}`, "spend_limit"},
		{foHost, 400, `{"error":{"message":"You have reached your specified workspace API usage limits."}}`, "spend_limit"},
		{foHost, 200, foNoCredit, ""},
		{"api.openai.com", 429, `{"error":{"type":"insufficient_quota","code":"insufficient_quota"}}`, "out_of_credit"},
		{"api.openai.com", 429, `{"error":{"type":"insufficient_quota","code":"credit_balance_exhausted"}}`, "out_of_credit"},
		{"api.openai.com", 429, `{"error":{"code":"project_spend_limit_exceeded"}}`, "spend_limit"},
		{"api.openai.com", 429, `{"error":{"type":"tokens","code":"rate_limit_exceeded"}}`, ""},
		{"api.openai.com", 429, `{"error":{"type":"rate_limit_error","code":"slow_down"}}`, ""},
		{"api.deepseek.com", 402, `{"error":{"message":"Insufficient Balance"}}`, "out_of_credit"},
		{"api.deepseek.com", 429, `{"error":{"message":"Rate limit"}}`, ""},
		{"openrouter.ai", 402, `{"error":{"code":402,"metadata":{"limit_source":"openrouter_credits"}}}`, "out_of_credit"},
		{"openrouter.ai", 402, `{"error":{"code":402,"metadata":{"limit_source":"openrouter_in_flight_budget"}}}`, ""},
		{"openrouter.ai", 403, `{"error":{"code":403,"metadata":{"limit_source":"openrouter_key_limit"}}}`, "spend_limit"},
		{"openrouter.ai", 403, `{"error":{"code":403,"message":"moderation"}}`, ""},
		{"example.com", 402, "not json", "out_of_credit"},
		{"example.com", 429, foNoCredit, ""},
	} {
		if got := keyExhausted(c.host, c.status, []byte(c.body)); got != c.want {
			t.Errorf("%s %d %s: %q, want %q", c.host, c.status, c.body, got, c.want)
		}
	}
}

// The events ride on the lease request, and one the control plane did not take
// is sent again.
func TestKeyEventsRideTheLeaseRequest(t *testing.T) {
	resetKeyStates(t)
	var got []leaseRequest
	fail := true
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req leaseRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		got = append(got, req)
		if fail {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		_, _ = io.WriteString(w, `{"items":[]}`)
	}))
	defer srv.Close()
	prev := cpURL
	cpURL = srv.URL
	defer func() { cpURL = prev }()

	markKeyExhausted("sbx_fo", &armedBinding{bindingID: "sb_1", keyID: "sec@1"}, "out_of_credit")
	_ = leaseOnce(t.Context(), []string{"sbx_other"})
	_ = leaseOnce(t.Context(), []string{"sbx_fo"})
	fail = false
	_ = leaseOnce(t.Context(), []string{"sbx_fo"})
	_ = leaseOnce(t.Context(), []string{"sbx_fo"})
	var n []int
	for _, r := range got {
		n = append(n, len(r.KeyEvents))
	}
	wantEq(t, "events per request", n, []int{0, 1, 1, 0})
	wantEq(t, "event", got[2].KeyEvents[0], keyEvent{SandboxID: "sbx_fo", Kind: "exhausted", BindingID: "sb_1", Reason: "out_of_credit", CooldownSeconds: 600})
}
