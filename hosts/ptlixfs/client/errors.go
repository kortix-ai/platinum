package client

import (
	"errors"
	"fmt"
	"net/http"
)

// Sentinel errors. Callers should use errors.Is against these; the concrete
// type carried is always *APIError.
var (
	// ErrNotFound is a 404 from lixvold: the path does not exist.
	ErrNotFound = errors.New("lixvold: not found")
	// ErrExists is a 409 with code lix_already_exists.
	ErrExists = errors.New("lixvold: already exists")
	// ErrUnsupported is the protocol's `lix_unsupported_operation`. It is a
	// hard, permanent refusal: Lix cannot express the operation at all.
	// ptlixfs maps it to EOPNOTSUPP and never retries it.
	ErrUnsupported = errors.New("lixvold: operation unsupported by Lix")
	// ErrQuota is a quota/size refusal (HTTP 507, or code lix_quota_exceeded).
	ErrQuota = errors.New("lixvold: quota exceeded")
	// ErrNotEmpty is a non-recursive delete of a non-empty directory.
	ErrNotEmpty = errors.New("lixvold: directory not empty")
	// ErrUnauthorized is a 401/403.
	ErrUnauthorized = errors.New("lixvold: unauthorized")
	// ErrDurabilityUnproven is the barrier's honest failure (HTTP 504).
	ErrDurabilityUnproven = errors.New("lixvold: durability unproven")
	// ErrNoRemote is returned by the barrier when no lix-server is configured.
	ErrNoRemote = errors.New("lixvold: no remote configured")
)

// APIError is the decoded error envelope documented in the component protocol:
//
//	{"error": "...", "code": "lix_unsupported_operation",
//	 "operation": "<name>", "reason": "<verbatim Lix limitation>"}
type APIError struct {
	StatusCode int    `json:"-"`
	Message    string `json:"error"`
	Code       string `json:"code"`
	Operation  string `json:"operation"`
	Reason     string `json:"reason"`

	// Method and Path describe the request that failed. They never contain
	// the bearer token (the client redacts credentials before building this).
	Method string `json:"-"`
	Path   string `json:"-"`
}

func (e *APIError) Error() string {
	s := fmt.Sprintf("lixvold %s %s: http %d", e.Method, e.Path, e.StatusCode)
	if e.Code != "" {
		s += " code=" + e.Code
	}
	if e.Operation != "" {
		s += " op=" + e.Operation
	}
	if e.Message != "" {
		s += ": " + e.Message
	}
	if e.Reason != "" {
		s += " (" + e.Reason + ")"
	}
	return s
}

// Unwrap maps the wire envelope onto the sentinels above. The `code` field
// wins over the HTTP status, because lixvold is explicit that an unsupported
// operation is always 409 + lix_unsupported_operation and never a silent no-op.
func (e *APIError) Unwrap() error {
	switch e.Code {
	case "lix_unsupported_operation":
		return ErrUnsupported
	case "lix_quota_exceeded":
		return ErrQuota
	case "lix_not_empty":
		return ErrNotEmpty
	case "lix_already_exists":
		return ErrExists
	case "lix_durability_unproven":
		return ErrDurabilityUnproven
	case "lix_no_remote_configured":
		return ErrNoRemote
	}
	switch e.StatusCode {
	case http.StatusNotFound:
		return ErrNotFound
	case http.StatusConflict:
		return ErrExists
	case http.StatusUnauthorized, http.StatusForbidden:
		return ErrUnauthorized
	case http.StatusInsufficientStorage:
		return ErrQuota
	case http.StatusGatewayTimeout:
		return ErrDurabilityUnproven
	}
	return nil
}

// Retryable reports whether the request may be retried. 5xx (except 501 Not
// Implemented and 504 durability-unproven, which are verdicts, not blips) and
// 429 are retryable; every 4xx is a verdict.
func (e *APIError) Retryable() bool {
	if e.Code == "lix_unsupported_operation" || e.Code == "lix_durability_unproven" {
		return false
	}
	switch e.StatusCode {
	case http.StatusTooManyRequests, http.StatusBadGateway,
		http.StatusServiceUnavailable, http.StatusInternalServerError:
		return true
	}
	return false
}
