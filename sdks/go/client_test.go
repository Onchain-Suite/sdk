package onchainsuite

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

const testKey = "sk_test_unit_key_0001"

type captured struct {
	Method string
	Path   string // escaped, as sent on the wire
	Header http.Header
	Body   []byte
}

type fake struct {
	mu      sync.Mutex
	reqs    []captured
	handler func(n int, w http.ResponseWriter, r *http.Request)
	srv     *httptest.Server
	sleeps  []time.Duration
}

func newFake(t *testing.T, h func(n int, w http.ResponseWriter, r *http.Request)) (*fake, *Client) {
	t.Helper()
	f := &fake{handler: h}
	f.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		f.mu.Lock()
		f.reqs = append(f.reqs, captured{r.Method, r.URL.EscapedPath(), r.Header.Clone(), body})
		n := len(f.reqs)
		f.mu.Unlock()
		f.handler(n, w, r)
	}))
	t.Cleanup(f.srv.Close)
	c, err := New(testKey, WithBaseURL(f.srv.URL+"/api/v1/"))
	if err != nil {
		t.Fatal(err)
	}
	c.sleep = func(_ context.Context, d time.Duration) error {
		f.mu.Lock()
		f.sleeps = append(f.sleeps, d)
		f.mu.Unlock()
		return nil
	}
	c.jitter = func() float64 { return 0.5 } // no jitter: factor 1.0
	return f, c
}

func okJSON(data string) func(int, http.ResponseWriter, *http.Request) {
	return func(_ int, w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"success":true,"data":`+data+`}`)
	}
}

func bodyMap(t *testing.T, b []byte) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal(b, &m); err != nil {
		t.Fatalf("body %q: %v", b, err)
	}
	return m
}

func checkCommonHeaders(t *testing.T, r captured, withBody bool) {
	t.Helper()
	if got := r.Header.Get("Authorization"); got != "Bearer "+testKey {
		t.Errorf("Authorization = %q", got)
	}
	if got := r.Header.Get("Accept"); got != "application/json" {
		t.Errorf("Accept = %q", got)
	}
	if got := r.Header.Get("User-Agent"); got != "onchainsuite-go/0.1.0" {
		t.Errorf("User-Agent = %q", got)
	}
	ct := r.Header.Get("Content-Type")
	if withBody && ct != "application/json" {
		t.Errorf("Content-Type = %q", ct)
	}
	if !withBody && ct != "" {
		t.Errorf("Content-Type on bodyless request = %q", ct)
	}
}

func TestTrackRequestShape(t *testing.T) {
	f, c := newFake(t, okJSON(`{"accepted":true,"deduplicated":false,"idempotencyKey":"k1","test":true}`))
	at := time.Date(2026, 12, 10, 12, 0, 0, 5_000_000, time.FixedZone("x", 3600))
	res, err := c.InApp.Track(context.Background(), "  user_1  ", "signed_up", &TrackOptions{
		Traits:         map[string]any{"plan": "pro", "gone": nil},
		Payload:        map[string]any{"source": "web"},
		IdempotencyKey: "k1",
		OccurredAt:     at,
	})
	if err != nil {
		t.Fatal(err)
	}
	if !res.Accepted || res.Deduplicated || res.IdempotencyKey != "k1" || !res.Test {
		t.Errorf("result = %+v", res)
	}
	r := f.reqs[0]
	if r.Method != "POST" || r.Path != "/api/v1/inapp/events" {
		t.Errorf("%s %s", r.Method, r.Path)
	}
	checkCommonHeaders(t, r, true)
	b := bodyMap(t, r.Body)
	if b["userId"] != "user_1" || b["event"] != "signed_up" || b["idempotencyKey"] != "k1" {
		t.Errorf("body = %v", b)
	}
	if b["occurredAt"] != "2026-12-10T11:00:00.005Z" {
		t.Errorf("occurredAt = %v", b["occurredAt"])
	}
	traits := b["traits"].(map[string]any)
	if v, ok := traits["gone"]; !ok || v != nil {
		t.Errorf("null trait not sent: %v", traits)
	}
}

func TestTrackOmitsOptionalAndStampsTime(t *testing.T) {
	f, c := newFake(t, okJSON(`{"accepted":true}`))
	fixed := time.Date(2026, 1, 2, 3, 4, 5, 678_900_000, time.UTC)
	c.now = func() time.Time { return fixed }
	if _, err := c.InApp.Track(context.Background(), "u", "e", nil); err != nil {
		t.Fatal(err)
	}
	raw := string(f.reqs[0].Body)
	want := `{"userId":"u","event":"e","occurredAt":"2026-01-02T03:04:05.678Z"}`
	if raw != want {
		t.Errorf("body\n got  %s\n want %s", raw, want)
	}
}

func TestSetTraits(t *testing.T) {
	f, c := newFake(t, okJSON(`{"ok":true}`))
	out, err := c.InApp.SetTraits(context.Background(), "a/b c:d@é", map[string]any{"plan": "pro", "old": nil})
	if err != nil {
		t.Fatal(err)
	}
	if out["ok"] != true {
		t.Errorf("out = %v", out)
	}
	r := f.reqs[0]
	if r.Method != "PATCH" || r.Path != "/api/v1/inapp/users/a%2Fb%20c%3Ad%40%C3%A9/traits" {
		t.Errorf("%s %s", r.Method, r.Path)
	}
	checkCommonHeaders(t, r, true)
	if string(r.Body) != `{"traits":{"old":null,"plan":"pro"}}` {
		t.Errorf("body = %s", r.Body)
	}
}

func TestSetSubscription(t *testing.T) {
	f, c := newFake(t, okJSON(`{"ok":true,"subscribed":false}`))
	out, err := c.InApp.SetSubscription(context.Background(), "user~1.x_y-z", false)
	if err != nil {
		t.Fatal(err)
	}
	if !out.OK || out.Subscribed {
		t.Errorf("out = %+v", out)
	}
	r := f.reqs[0]
	if r.Method != "PUT" || r.Path != "/api/v1/inapp/users/user~1.x_y-z/subscription" {
		t.Errorf("%s %s", r.Method, r.Path)
	}
	checkCommonHeaders(t, r, true)
	if string(r.Body) != `{"subscribed":false}` {
		t.Errorf("body = %s", r.Body)
	}
}

func TestEraseUser(t *testing.T) {
	f, c := newFake(t, func(_ int, w http.ResponseWriter, _ *http.Request) { w.WriteHeader(204) })
	out, err := c.InApp.EraseUser(context.Background(), "user 1")
	if err != nil {
		t.Fatal(err)
	}
	if out != nil {
		t.Errorf("out = %v", out)
	}
	r := f.reqs[0]
	if r.Method != "DELETE" || r.Path != "/api/v1/inapp/users/user%201" {
		t.Errorf("%s %s", r.Method, r.Path)
	}
	checkCommonHeaders(t, r, false)
	if len(r.Body) != 0 {
		t.Errorf("body = %s", r.Body)
	}
}

func TestPush(t *testing.T) {
	f, c := newFake(t, okJSON(`{"id":"msg_1"}`))
	out, err := c.InApp.Push(context.Background(), PushParams{
		UserID: " u1 ", Title: "Hi", Body: "There", CTALabel: "Open", CTAURL: "https://x.test",
	})
	if err != nil {
		t.Fatal(err)
	}
	if out["id"] != "msg_1" {
		t.Errorf("out = %v", out)
	}
	r := f.reqs[0]
	if r.Method != "POST" || r.Path != "/api/v1/inapp/push" {
		t.Errorf("%s %s", r.Method, r.Path)
	}
	checkCommonHeaders(t, r, true)
	want := `{"userId":"u1","title":"Hi","body":"There","ctaLabel":"Open","ctaUrl":"https://x.test"}`
	if string(r.Body) != want {
		t.Errorf("body\n got  %s\n want %s", r.Body, want)
	}

	if _, err := c.InApp.Push(context.Background(), PushParams{
		WalletAddress: "0xabc", TemplateID: "tpl_1", Variables: map[string]string{"n": "1"},
	}); err != nil {
		t.Fatal(err)
	}
	if got := string(f.reqs[1].Body); got != `{"walletAddress":"0xabc","templateId":"tpl_1","variables":{"n":"1"}}` {
		t.Errorf("wallet body = %s", got)
	}
}

func TestUnwrapNoEnvelope(t *testing.T) {
	_, c := newFake(t, func(_ int, w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, `{"ok":true,"subscribed":true}`)
	})
	out, err := c.InApp.SetSubscription(context.Background(), "u", true)
	if err != nil {
		t.Fatal(err)
	}
	if !out.OK || !out.Subscribed {
		t.Errorf("out = %+v", out)
	}
}

func TestErrorEnvelope(t *testing.T) {
	_, c := newFake(t, func(_ int, w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("X-Request-Id", "req_42")
		w.WriteHeader(422)
		_, _ = io.WriteString(w, `{"success":false,"error":{"code":"PERSONAL_IDENTIFIER_REJECTED","message":"no email","details":{"field":"email"}}}`)
	})
	_, err := c.InApp.SetTraits(context.Background(), "u", map[string]any{"email": "x@y.test"})
	var e *Error
	if !errors.As(err, &e) {
		t.Fatalf("err = %v", err)
	}
	if e.Status != 422 || e.Code != "PERSONAL_IDENTIFIER_REJECTED" || e.Message != "no email" || e.RequestID != "req_42" {
		t.Errorf("e = %+v", e)
	}
	if d, _ := e.Details.(map[string]any); d["field"] != "email" {
		t.Errorf("details = %v", e.Details)
	}
	if e.HasRetryAfter {
		t.Error("unexpected RetryAfter")
	}
	if strings.Contains(e.Error(), testKey) {
		t.Error("error message leaks the API key")
	}
}

func TestErrorFallbacks(t *testing.T) {
	cases := []struct {
		status  int
		body    string
		code    string
		message string
	}{
		{400, `{"message":["a must be set","b is bad"]}`, "HTTP_ERROR", "a must be set; b is bad"},
		{401, ``, "UNAUTHORIZED", "Request failed with status 401"},
		{403, `not json`, "FORBIDDEN", "Request failed with status 403"},
		{404, `{"error":{"message":"nope"}}`, "NOT_FOUND", "nope"},
		{409, `{"error":{"code":"","message":["x","y"]}}`, "HTTP_ERROR", "x; y"},
		{422, `{"error":{"code":42}}`, "HTTP_ERROR", "Request failed with status 422"},
		{429, `{}`, "RATE_LIMITED", "Request failed with status 429"},
		{500, `{}`, "INTERNAL_ERROR", "Request failed with status 500"},
		{503, `{"message":"down"}`, "INTERNAL_ERROR", "down"},
		{418, `{"error":{"message":null},"message":"teapot"}`, "HTTP_ERROR", "teapot"},
	}
	for _, tc := range cases {
		tc := tc
		_, c := newFake(t, func(_ int, w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(tc.status)
			_, _ = io.WriteString(w, tc.body)
		})
		c.maxRetries = 0
		_, err := c.InApp.EraseUser(context.Background(), "u")
		var e *Error
		if !errors.As(err, &e) {
			t.Fatalf("%d: err = %v", tc.status, err)
		}
		if e.Status != tc.status || e.Code != tc.code || e.Message != tc.message {
			t.Errorf("%d: got %d %s %q", tc.status, e.Status, e.Code, e.Message)
		}
	}
}

func TestErrorDetailsAndRequestID(t *testing.T) {
	h := http.Header{}
	h.Set("X-Request-Id", "req_header")
	now := time.Now()

	// Nested API error object: details unwrapped one level.
	e := errorFromResponse(400, []byte(`{"error":{"code":"VALIDATION","details":{"code":"X","message":"m","details":{"field":"userId"}}}}`), h, now)
	if d, _ := e.Details.(map[string]any); d["field"] != "userId" {
		t.Errorf("nested details = %v", e.Details)
	}
	// An object with "details" but no code/message is kept as is.
	e = errorFromResponse(400, []byte(`{"error":{"details":{"details":1,"other":2}}}`), h, now)
	if d, _ := e.Details.(map[string]any); d["other"] != float64(2) {
		t.Errorf("plain details = %v", e.Details)
	}

	// requestId: first non-empty of meta.requestId, body.requestId, header.
	// A picked "unknown" means none, with no fall-through to later sources.
	cases := []struct{ body, want string }{
		{`{"meta":{"requestId":"req_meta"},"requestId":"req_body"}`, "req_meta"},
		{`{"meta":{"requestId":""},"requestId":"req_body"}`, "req_body"},
		{`{"requestId":"unknown"}`, ""},
		{`{"meta":{"requestId":"unknown"},"requestId":"req_body"}`, ""},
		{`{}`, "req_header"},
	}
	for _, tc := range cases {
		if got := errorFromResponse(500, []byte(tc.body), h, now).RequestID; got != tc.want {
			t.Errorf("%s: requestId %q, want %q", tc.body, got, tc.want)
		}
	}
	h.Set("X-Request-Id", "unknown")
	if got := errorFromResponse(500, []byte(`{}`), h, now).RequestID; got != "" {
		t.Errorf("unknown header kept: %q", got)
	}
}

func TestRetryAfterParsing(t *testing.T) {
	now := time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC)
	if d, ok := parseRetryAfter("7", now); !ok || d != 7*time.Second {
		t.Errorf("seconds: %v %v", d, ok)
	}
	if d, ok := parseRetryAfter(now.Add(90*time.Second).Format(http.TimeFormat), now); !ok || d != 90*time.Second {
		t.Errorf("date: %v %v", d, ok)
	}
	if _, ok := parseRetryAfter("soon", now); ok {
		t.Error("garbage accepted")
	}
}

func TestRetry429HonoursRetryAfter(t *testing.T) {
	f, c := newFake(t, func(n int, w http.ResponseWriter, _ *http.Request) {
		if n == 1 {
			w.Header().Set("Retry-After", "3")
			w.WriteHeader(429)
			_, _ = io.WriteString(w, `{"error":{"code":"RATE_LIMITED","message":"slow down"}}`)
			return
		}
		okJSON(`{"ok":true}`)(n, w, nil)
	})
	// SetTraits is not safe to repeat, but 429 is always retried.
	if _, err := c.InApp.SetTraits(context.Background(), "u", map[string]any{"a": 1}); err != nil {
		t.Fatal(err)
	}
	if len(f.reqs) != 2 {
		t.Fatalf("requests = %d", len(f.reqs))
	}
	if len(f.sleeps) != 1 || f.sleeps[0] != 3*time.Second {
		t.Errorf("sleeps = %v", f.sleeps)
	}
	if string(f.reqs[0].Body) != string(f.reqs[1].Body) {
		t.Error("retry changed the body")
	}
}

func TestRetry429CapsRetryAfterAndBacksOff(t *testing.T) {
	f, c := newFake(t, func(n int, w http.ResponseWriter, _ *http.Request) {
		if n == 1 {
			w.Header().Set("Retry-After", "3600")
		}
		w.WriteHeader(429)
	})
	_, err := c.InApp.SetSubscription(context.Background(), "u", true)
	var e *Error
	if !errors.As(err, &e) || e.Code != "RATE_LIMITED" || e.Status != 429 {
		t.Fatalf("err = %v", err)
	}
	if len(f.reqs) != 3 { // 1 + maxRetries(2)
		t.Fatalf("requests = %d", len(f.reqs))
	}
	// First wait: Retry-After capped at 30 s; second: backoff 0.5 s × 2^1 = 1 s.
	if len(f.sleeps) != 2 || f.sleeps[0] != 30*time.Second || f.sleeps[1] != time.Second {
		t.Errorf("sleeps = %v", f.sleeps)
	}
}

func TestTrackRetries5xxWithSameOccurredAt(t *testing.T) {
	f, c := newFake(t, func(n int, w http.ResponseWriter, r *http.Request) {
		if n < 3 {
			w.WriteHeader(503)
			return
		}
		okJSON(`{"accepted":true}`)(n, w, r)
	})
	calls := 0
	c.now = func() time.Time { calls++; return time.Unix(1765368000+int64(calls), 0) }
	if _, err := c.InApp.Track(context.Background(), "u", "e", nil); err != nil {
		t.Fatal(err)
	}
	if len(f.reqs) != 3 {
		t.Fatalf("requests = %d", len(f.reqs))
	}
	first := bodyMap(t, f.reqs[0].Body)["occurredAt"]
	for i, r := range f.reqs {
		if got := bodyMap(t, r.Body)["occurredAt"]; got != first {
			t.Errorf("attempt %d occurredAt %v != %v", i, got, first)
		}
	}
	if len(f.sleeps) != 2 || f.sleeps[0] != 500*time.Millisecond || f.sleeps[1] != time.Second {
		t.Errorf("sleeps = %v", f.sleeps)
	}
}

func TestNonSafeCallsDoNotRetry5xx(t *testing.T) {
	f, c := newFake(t, func(_ int, w http.ResponseWriter, _ *http.Request) { w.WriteHeader(500) })
	_, err := c.InApp.Push(context.Background(), PushParams{UserID: "u", Title: "t"})
	var e *Error
	if !errors.As(err, &e) || e.Code != "INTERNAL_ERROR" {
		t.Fatalf("err = %v", err)
	}
	if len(f.reqs) != 1 || len(f.sleeps) != 0 {
		t.Errorf("requests = %d sleeps = %v", len(f.reqs), f.sleeps)
	}
}

func TestMaxRetriesZero(t *testing.T) {
	f, c := newFake(t, func(_ int, w http.ResponseWriter, _ *http.Request) { w.WriteHeader(429) })
	c.maxRetries = 0
	_, _ = c.InApp.Track(context.Background(), "u", "e", nil)
	if len(f.reqs) != 1 {
		t.Errorf("requests = %d", len(f.reqs))
	}
}

func TestTimeoutAndNetworkError(t *testing.T) {
	block := make(chan struct{})
	f, c := newFake(t, func(_ int, w http.ResponseWriter, r *http.Request) {
		select {
		case <-block:
		case <-r.Context().Done():
		}
	})
	defer close(block)
	c.timeout = 50 * time.Millisecond
	_, err := c.InApp.Track(context.Background(), "u", "e", nil)
	var e *Error
	if !errors.As(err, &e) || e.Code != "TIMEOUT" || e.Status != 0 {
		t.Fatalf("err = %v", err)
	}
	if n := len(f.reqs); n != 3 { // Track is safe to repeat
		t.Errorf("timeout attempts = %d", n)
	}

	// Network error: nothing listening.
	c2, _ := New(testKey, WithBaseURL("http://127.0.0.1:1"), WithMaxRetries(0))
	_, err = c2.InApp.SetSubscription(context.Background(), "u", true)
	if !errors.As(err, &e) || e.Code != "NETWORK_ERROR" {
		t.Fatalf("err = %v", err)
	}
	if strings.Contains(err.Error(), testKey) {
		t.Error("network error leaks the API key")
	}
}

func TestValidationMakesNoRequest(t *testing.T) {
	f, c := newFake(t, okJSON(`{}`))
	ctx := context.Background()
	long := strings.Repeat("x", 257)
	astral := strings.Repeat("😀", 129) // 258 UTF-16 units
	checks := []struct {
		name string
		fn   func() error
	}{
		{"track empty", func() error { _, e := c.InApp.Track(ctx, "   ", "e", nil); return e }},
		{"track long", func() error { _, e := c.InApp.Track(ctx, long, "e", nil); return e }},
		{"track astral", func() error { _, e := c.InApp.Track(ctx, astral, "e", nil); return e }},
		{"traits empty", func() error { _, e := c.InApp.SetTraits(ctx, "", nil); return e }},
		{"sub empty", func() error { _, e := c.InApp.SetSubscription(ctx, "\t", true); return e }},
		{"erase long", func() error { _, e := c.InApp.EraseUser(ctx, long); return e }},
		{"push none", func() error { _, e := c.InApp.Push(ctx, PushParams{Title: "t"}); return e }},
		{"push both", func() error {
			_, e := c.InApp.Push(ctx, PushParams{UserID: "u", WalletAddress: "0x1"})
			return e
		}},
		{"push blank", func() error {
			_, e := c.InApp.Push(ctx, PushParams{UserID: "  ", WalletAddress: " "})
			return e
		}},
		{"push long", func() error { _, e := c.InApp.Push(ctx, PushParams{UserID: long}); return e }},
	}
	for _, ch := range checks {
		if err := ch.fn(); !errors.Is(err, ErrInvalidArgument) {
			t.Errorf("%s: want ErrInvalidArgument, got %v", ch.name, err)
		}
	}
	if len(f.reqs) != 0 {
		t.Errorf("validation sent %d requests", len(f.reqs))
	}
	// Exactly 256 is fine.
	if _, err := c.InApp.EraseUser(ctx, strings.Repeat("x", 256)); err != nil {
		t.Errorf("256 chars rejected: %v", err)
	}
}

func TestTokenValidationAndDefaults(t *testing.T) {
	now := time.Unix(1765368000, 0)
	if _, err := CreateUserToken("u", "uis_live_x", WithNow(now), WithExpiresIn(1500*time.Millisecond)); !errors.Is(err, ErrInvalidArgument) {
		t.Errorf("fractional expiresIn: %v", err)
	}
	if _, err := CreateUserToken("u", "uis_live_x", WithNow(now), WithExpiresIn(30*24*time.Hour)); err != nil {
		t.Errorf("30 days rejected: %v", err)
	}
	tok, err := CreateUserToken(" u<&> ", "uis_test_x", WithNow(now))
	if err != nil {
		t.Fatal(err)
	}
	payload := strings.Split(tok, ".")[1]
	want := `{"sub":"u<&>","iat":1765368000,"exp":1765371600}`
	if got, _ := decodeB64(payload); got != want {
		t.Errorf("payload %s, want %s", got, want)
	}
}

func TestNewEnvFallback(t *testing.T) {
	t.Setenv("ONCHAINSUITE_API_KEY", "")
	t.Setenv("ONCHAINSUITE_BASE_URL", "")
	if _, err := New(""); !errors.Is(err, ErrInvalidArgument) {
		t.Errorf("missing key: %v", err)
	}
	t.Setenv("ONCHAINSUITE_API_KEY", "sk_test_from_env")
	t.Setenv("ONCHAINSUITE_BASE_URL", "https://staging.example.test/api/v1/")
	c, err := New("")
	if err != nil {
		t.Fatal(err)
	}
	if c.apiKey != "sk_test_from_env" || c.baseURL != "https://staging.example.test/api/v1" {
		t.Errorf("key/base = %q", c.baseURL)
	}
	c, _ = New("sk_test_explicit", WithBaseURL("https://x.test"), WithTimeout(time.Second), WithMaxRetries(5))
	if c.apiKey != "sk_test_explicit" || c.baseURL != "https://x.test" || c.timeout != time.Second || c.maxRetries != 5 {
		t.Errorf("options not applied: %+v", c)
	}
}

func TestWithHTTPClient(t *testing.T) {
	var used bool
	hc := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		used = true
		return &http.Response{StatusCode: 200, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(`{"success":true,"data":{"ok":true}}`)), Request: r}, nil
	})}
	c, _ := New(testKey, WithHTTPClient(hc))
	if _, err := c.InApp.EraseUser(context.Background(), "u"); err != nil || !used {
		t.Errorf("err=%v used=%v", err, used)
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestWebhookExtra(t *testing.T) {
	v := loadVectors(t)
	c := v.Webhook.Valid[0]
	if _, err := VerifyWebhook([]byte(v.Webhook.Body), c.Header, ""); !errors.Is(err, ErrInvalidArgument) {
		t.Errorf("empty secret: %v", err)
	}
	// Tampered body fails.
	if _, err := VerifyWebhook([]byte(v.Webhook.Body+" "), c.Header, v.Webhook.Secret, WithNow(time.Unix(c.Now, 0))); !errors.Is(err, ErrWebhookVerification) {
		t.Errorf("tampered body: %v", err)
	}
	// Tolerance off accepts an old delivery.
	if _, err := VerifyWebhook([]byte(v.Webhook.Body), c.Header, v.Webhook.Secret, WithTolerance(-1), WithNow(time.Unix(c.Now+1e6, 0))); err != nil {
		t.Errorf("tolerance off: %v", err)
	}
}
