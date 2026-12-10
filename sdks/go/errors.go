package onchainsuite

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// ErrInvalidArgument is wrapped by every client-side validation error. These
// are raised before any network call.
var ErrInvalidArgument = errors.New("onchainsuite: invalid argument")

// ErrWebhookVerification is wrapped by every error VerifyWebhook returns for
// an unauthentic, malformed or stale delivery. Check it with errors.Is.
var ErrWebhookVerification = errors.New("onchainsuite: webhook verification failed")

func invalidArg(format string, args ...any) error {
	return fmt.Errorf("%w: %s", ErrInvalidArgument, fmt.Sprintf(format, args...))
}

func verifyErr(msg string) error {
	return fmt.Errorf("%w: %s", ErrWebhookVerification, msg)
}

// Error is returned for every failed API call: any non-2xx response, a
// network failure (Code "NETWORK_ERROR") or a timeout (Code "TIMEOUT").
// Branch on Code, never on Message.
type Error struct {
	// Status is the HTTP status, or 0 when no response arrived.
	Status int
	// Code is the API's machine-readable code, or a fallback derived from Status.
	Code string
	// Message is a human-readable description. It never contains the API key.
	Message string
	// Details is the API's body.error.details, decoded from JSON (nil if absent).
	Details any
	// RequestID is body.meta.requestId, body.requestId or the x-request-id header; quote it to support.
	RequestID string
	// RetryAfter is the Retry-After header. Zero when HasRetryAfter is false.
	RetryAfter time.Duration
	// HasRetryAfter reports whether the response carried a usable Retry-After.
	HasRetryAfter bool

	cause error
}

func (e *Error) Error() string {
	if e.Status > 0 {
		return fmt.Sprintf("onchainsuite: %s (%d): %s", e.Code, e.Status, e.Message)
	}
	return fmt.Sprintf("onchainsuite: %s: %s", e.Code, e.Message)
}

// Unwrap exposes the underlying transport error (for example
// context.DeadlineExceeded) on NETWORK_ERROR and TIMEOUT errors.
func (e *Error) Unwrap() error { return e.cause }

func fallbackCode(status int) string {
	switch {
	case status == 401:
		return "UNAUTHORIZED"
	case status == 403:
		return "FORBIDDEN"
	case status == 404:
		return "NOT_FOUND"
	case status == 429:
		return "RATE_LIMITED"
	case status >= 500:
		return "INTERNAL_ERROR"
	default:
		return "HTTP_ERROR"
	}
}

// errorFromResponse maps a non-2xx response to *Error. It matches the Node
// SDK's errorFromResponse (src/server/errors.ts) and the shared SPEC.md.
func errorFromResponse(status int, raw []byte, h http.Header, now time.Time) *Error {
	e := &Error{Status: status, Code: fallbackCode(status)}

	var body map[string]any
	_ = json.Unmarshal(raw, &body) // a non-object body leaves body nil

	errObj, _ := body["error"].(map[string]any)
	if c, ok := errObj["code"].(string); ok && c != "" {
		e.Code = c
	}

	// The API nests its own error object inside error.details
	// ({code, message, details}); the useful details are one level down.
	e.Details = errObj["details"]
	if inner, ok := e.Details.(map[string]any); ok {
		_, hasDetails := inner["details"]
		_, hasCode := inner["code"]
		_, hasMessage := inner["message"]
		if hasDetails && (hasCode || hasMessage) {
			e.Details = inner["details"]
		}
	}

	// error.message, else body.message (a JSON null counts as absent).
	rawMessage := errObj["message"]
	if rawMessage == nil {
		rawMessage = body["message"]
	}
	switch m := rawMessage.(type) {
	case []any:
		parts := make([]string, 0, len(m))
		for _, p := range m {
			if s, ok := p.(string); ok {
				parts = append(parts, s)
			} else {
				b, _ := json.Marshal(p)
				parts = append(parts, string(b))
			}
		}
		e.Message = strings.Join(parts, "; ")
	case string:
		e.Message = m
	}
	if _, isArray := rawMessage.([]any); !isArray && e.Message == "" {
		e.Message = "Request failed with status " + strconv.Itoa(status)
	}

	meta, _ := body["meta"].(map[string]any)
	// First non-empty source wins; if it is "unknown" the ID is left empty
	// (no fall-through), as in the Node SDK.
	for _, candidate := range []any{meta["requestId"], body["requestId"], h.Get("X-Request-Id")} {
		if s, ok := candidate.(string); ok && s != "" {
			if s != "unknown" {
				e.RequestID = s
			}
			break
		}
	}

	if d, ok := parseRetryAfter(h.Get("Retry-After"), now); ok {
		e.RetryAfter = d
		e.HasRetryAfter = true
	}
	return e
}

// parseRetryAfter reads delay-seconds or an HTTP-date (RFC 9110 §10.2.3).
func parseRetryAfter(v string, now time.Time) (time.Duration, bool) {
	v = strings.TrimSpace(v)
	if v == "" {
		return 0, false
	}
	if n, err := strconv.ParseInt(v, 10, 64); err == nil {
		if n < 0 {
			return 0, false
		}
		return time.Duration(n) * time.Second, true
	}
	if t, err := http.ParseTime(v); err == nil {
		d := t.Sub(now)
		if d < 0 {
			d = 0
		}
		// Whole seconds, rounded up, like the other SDKs.
		secs := (d + time.Second - 1) / time.Second
		return secs * time.Second, true
	}
	return 0, false
}
