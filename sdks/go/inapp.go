package onchainsuite

import (
	"context"
	"encoding/json"
	"strings"
	"time"
	"unicode"
)

// maxUserIDLength is measured in UTF-16 code units, like the API and the Node SDK.
const maxUserIDLength = 256

// InAppService is client.InApp: in-app messages for web2 users (no wallet),
// addressed by YOUR user ID. OnchainSuite stores only a keyed hash of the ID.
//
// Personal data is refused: traits and payloads with email, phone, name or
// address fields fail with code PERSONAL_IDENTIFIER_REJECTED. An sk_test_ key
// validates every call and writes nothing.
type InAppService struct{ c *Client }

// TrackOptions are the optional fields of Track. Zero values are omitted.
type TrackOptions struct {
	// Traits are non-personal traits merged before the event runs. A nil
	// value removes the trait.
	Traits map[string]any
	// Payload holds event properties journeys can branch on.
	Payload map[string]any
	// IdempotencyKey dedupes repeats server-side.
	IdempotencyKey string
	// OccurredAt is when the event happened (at most 7 days ago). Zero means
	// now, stamped once before the first attempt so retries dedupe.
	OccurredAt time.Time
}

// TrackResult is the answer to Track.
type TrackResult struct {
	Accepted       bool   `json:"accepted"`
	Deduplicated   bool   `json:"deduplicated"`
	IdempotencyKey string `json:"idempotencyKey,omitempty"`
	Test           bool   `json:"test"`
}

// SubscriptionResult is the answer to SetSubscription.
type SubscriptionResult struct {
	OK         bool `json:"ok"`
	Subscribed bool `json:"subscribed"`
}

// PushParams addresses one in-app message. Set exactly one of UserID and
// WalletAddress. Empty fields are not sent.
type PushParams struct {
	UserID        string            `json:"userId,omitempty"`
	WalletAddress string            `json:"walletAddress,omitempty"`
	Title         string            `json:"title,omitempty"`
	Body          string            `json:"body,omitempty"`
	TemplateID    string            `json:"templateId,omitempty"`
	Variables     map[string]string `json:"variables,omitempty"`
	CTALabel      string            `json:"ctaLabel,omitempty"`
	CTAURL        string            `json:"ctaUrl,omitempty"`
}

type trackBody struct {
	UserID         string         `json:"userId"`
	Event          string         `json:"event"`
	Traits         map[string]any `json:"traits,omitempty"`
	Payload        map[string]any `json:"payload,omitempty"`
	IdempotencyKey string         `json:"idempotencyKey,omitempty"`
	OccurredAt     string         `json:"occurredAt"`
}

// Track records an event for a user (POST /inapp/events); matching journeys
// start. It is the one call retried on 5xx, network errors and timeouts,
// because the server dedupes it.
func (s *InAppService) Track(ctx context.Context, userID, event string, opts *TrackOptions) (*TrackResult, error) {
	id, err := requireUserID(userID, "Track")
	if err != nil {
		return nil, err
	}
	if opts == nil {
		opts = &TrackOptions{}
	}
	at := opts.OccurredAt
	if at.IsZero() {
		at = s.c.now()
	}
	body := trackBody{
		UserID:         id,
		Event:          event,
		Traits:         opts.Traits,
		Payload:        opts.Payload,
		IdempotencyKey: opts.IdempotencyKey,
		OccurredAt:     formatISO(at),
	}
	data, err := s.c.do(ctx, request{method: "POST", path: "/inapp/events", body: body, safeToRepeat: true})
	if err != nil {
		return nil, err
	}
	out := &TrackResult{}
	if len(data) > 0 {
		_ = json.Unmarshal(data, out)
	}
	return out, nil
}

// SetTraits merges traits for a user (PATCH /inapp/users/{userId}/traits).
// A nil value removes that trait.
func (s *InAppService) SetTraits(ctx context.Context, userID string, traits map[string]any) (map[string]any, error) {
	id, err := requireUserID(userID, "SetTraits")
	if err != nil {
		return nil, err
	}
	if traits == nil {
		traits = map[string]any{}
	}
	data, err := s.c.do(ctx, request{
		method: "PATCH",
		path:   "/inapp/users/" + escapePathSegment(id) + "/traits",
		body:   map[string]any{"traits": traits},
	})
	if err != nil {
		return nil, err
	}
	return decodeMap(data), nil
}

// SetSubscription opts a user out of (false) or back into (true) in-app
// messages (PUT /inapp/users/{userId}/subscription).
func (s *InAppService) SetSubscription(ctx context.Context, userID string, subscribed bool) (*SubscriptionResult, error) {
	id, err := requireUserID(userID, "SetSubscription")
	if err != nil {
		return nil, err
	}
	data, err := s.c.do(ctx, request{
		method: "PUT",
		path:   "/inapp/users/" + escapePathSegment(id) + "/subscription",
		body:   map[string]bool{"subscribed": subscribed},
	})
	if err != nil {
		return nil, err
	}
	out := &SubscriptionResult{}
	if len(data) > 0 {
		_ = json.Unmarshal(data, out)
	}
	return out, nil
}

// EraseUser erases everything held for a user: traits, events, journeys,
// devices and message history (DELETE /inapp/users/{userId}). Cannot be undone.
func (s *InAppService) EraseUser(ctx context.Context, userID string) (map[string]any, error) {
	id, err := requireUserID(userID, "EraseUser")
	if err != nil {
		return nil, err
	}
	data, err := s.c.do(ctx, request{method: "DELETE", path: "/inapp/users/" + escapePathSegment(id)})
	if err != nil {
		return nil, err
	}
	return decodeMap(data), nil
}

// Push sends one in-app message to a user ID or a wallet (POST /inapp/push).
func (s *InAppService) Push(ctx context.Context, p PushParams) (map[string]any, error) {
	p.UserID = trimJS(p.UserID)
	p.WalletAddress = trimJS(p.WalletAddress)
	if (p.UserID != "") == (p.WalletAddress != "") {
		return nil, invalidArg("Push: give exactly one of UserID or WalletAddress")
	}
	if p.UserID != "" && utf16Len(p.UserID) > maxUserIDLength {
		return nil, invalidArg("Push: userId must be at most %d characters", maxUserIDLength)
	}
	data, err := s.c.do(ctx, request{method: "POST", path: "/inapp/push", body: p})
	if err != nil {
		return nil, err
	}
	return decodeMap(data), nil
}

func requireUserID(userID, fn string) (string, error) {
	id := trimJS(userID)
	if id == "" {
		return "", invalidArg("%s: userId is required", fn)
	}
	if utf16Len(id) > maxUserIDLength {
		return "", invalidArg("%s: userId must be at most %d characters", fn, maxUserIDLength)
	}
	return id, nil
}

// trimJS trims what JavaScript's String.prototype.trim trims: Unicode
// whitespace, line terminators and the BOM.
func trimJS(s string) string {
	return strings.TrimFunc(s, func(r rune) bool { return unicode.IsSpace(r) || r == 0xFEFF })
}

func utf16Len(s string) int {
	n := 0
	for _, r := range s {
		if r >= 0x10000 {
			n += 2 // a surrogate pair
		} else {
			n++
		}
	}
	return n
}

// formatISO renders an ISO 8601 UTC time with milliseconds and Z.
func formatISO(t time.Time) string {
	return t.UTC().Format("2006-01-02T15:04:05.000Z")
}

// escapePathSegment percent-encodes everything except RFC 3986 unreserved
// characters (A-Z a-z 0-9 - . _ ~), so "/" and other delimiters are encoded.
func escapePathSegment(s string) string {
	const hex = "0123456789ABCDEF"
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		if ('A' <= c && c <= 'Z') || ('a' <= c && c <= 'z') || ('0' <= c && c <= '9') ||
			c == '-' || c == '.' || c == '_' || c == '~' {
			b.WriteByte(c)
			continue
		}
		b.WriteByte('%')
		b.WriteByte(hex[c>>4])
		b.WriteByte(hex[c&15])
	}
	return b.String()
}
