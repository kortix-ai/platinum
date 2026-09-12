package main

import "testing"

// The runtime-readiness verdict lives in the BODY, not the status line.
//
// probeRuntimeReady used to return true for ANY 2xx: it read the body and then
// discarded it on the success path. But /kortix/health is the DAEMON's own
// liveness probe and answers 200 unconditionally — its source says so outright:
// "Always returns 200 even when opencode is down — this is the daemon's own
// liveness probe, not opencode's."
//
// So the check could only ever answer true. Measured on prod 2026-08-06: across
// 4286 sandboxes runtimeReady=false had NEVER been recorded once, and
// runtimeReason was null 4286/4286. Reproduced live by killing opencode inside a
// real sandbox: 149 of 150 samples were
//     200 {"status":"starting","runtimeReady":false}
// — the runtime was telling us it was not ready, in the body, and we reported
// ready anyway. That is exactly the wedged-runtime case the field exists for.
//
// Bodies below are the REAL shapes the daemon emits.

func readyStr(r *bool) string {
	if r == nil {
		return "unknown"
	}
	if *r {
		return "true"
	}
	return "false"
}

func TestInterpretRuntimeHealth(t *testing.T) {
	cases := []struct {
		name       string
		status     int
		body       string
		wantReady  string
		wantReason string
	}{
		{
			// THE BUG: 200 with runtimeReady:false was reported as READY.
			name:       "200 but the body says not ready",
			status:     200,
			body:       `{"daemon":"ok","status":"starting","runtimeReady":false,"opencode":"starting","opencode_pid":174}`,
			wantReady:  "false",
			wantReason: "starting",
		},
		{
			name:      "200 and genuinely ready",
			status:    200,
			body:      `{"daemon":"ok","status":"ok","runtimeReady":true,"opencode":"ok","uptime_s":2,"repo_ready":true}`,
			wantReady: "true",
		},
		{
			// boot_error is what the daemon actually emits — NOT reason/error, so
			// the old non-2xx parse would have missed the explanation anyway.
			name:       "200, not ready, with a boot_error",
			status:     200,
			body:       `{"daemon":"ok","status":"error","runtimeReady":false,"boot_error":"initial_opencode_session_failed"}`,
			wantReady:  "false",
			wantReason: "initial_opencode_session_failed",
		},
		{
			// A foreign image that merely happens to serve :8000. UNKNOWN, never
			// false — turning "I can't tell" into "broken" would false-flag every
			// non-Kortix template.
			name:      "200 from an image with no runtimeReady field",
			status:    200,
			body:      `{"status":"ok"}`,
			wantReady: "unknown",
		},
		{
			name:      "200 with unparseable body",
			status:    200,
			body:      `<html>hello</html>`,
			wantReady: "unknown",
		},
		{
			name:      "200 with an empty body",
			status:    200,
			body:      ``,
			wantReady: "unknown",
		},
		{
			name:       "non-2xx with a reason",
			status:     503,
			body:       `{"error":"sandbox runtime not ready","reason":"initial_opencode_session_failed"}`,
			wantReady:  "false",
			wantReason: "initial_opencode_session_failed",
		},
		{
			name:       "non-2xx with no usable body falls back to the status code",
			status:     502,
			body:       `nonsense`,
			wantReady:  "false",
			wantReason: "runtime_http_502",
		},
	}

	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			ready, reason := interpretRuntimeHealth(c.status, []byte(c.body))
			if got := readyStr(ready); got != c.wantReady {
				t.Fatalf("ready = %s, want %s (body %s)", got, c.wantReady, c.body)
			}
			if c.wantReason != "" && reason != c.wantReason {
				t.Fatalf("reason = %q, want %q", reason, c.wantReason)
			}
		})
	}
}

// A "not ready" verdict must always carry SOMETHING an operator can act on;
// an empty reason is how the original incident stayed undiagnosable.
func TestNotReadyAlwaysHasAReason(t *testing.T) {
	for _, body := range []string{
		`{"runtimeReady":false}`,
		`{"runtimeReady":false,"status":""}`,
		`{"runtimeReady":false,"status":"down"}`,
	} {
		ready, reason := interpretRuntimeHealth(200, []byte(body))
		if ready == nil || *ready {
			t.Fatalf("body %s should be not-ready", body)
		}
		if reason == "" {
			t.Fatalf("body %s produced an EMPTY reason", body)
		}
	}
}
