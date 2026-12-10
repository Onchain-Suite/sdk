// Package onchainsuite is the OnchainSuite server SDK for Go: in-app events
// and messages for web2 users, user tokens for the browser SDK, and webhook
// verification. It uses only the standard library.
package onchainsuite

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"math/rand"
	"net/http"
	"os"
	"strings"
	"time"
)

// Version is the SDK version, sent in the User-Agent header.
const Version = "0.1.0"

// DefaultBaseURL is the production API.
const DefaultBaseURL = "https://api.onchainsuite.com/api/v1"

const (
	defaultTimeout    = 30 * time.Second
	defaultMaxRetries = 2
	maxRetryAfter     = 30 * time.Second
	maxBackoff        = 8 * time.Second
	userAgent         = "onchainsuite-go/" + Version
)

// Client talks to the OnchainSuite API. It is safe for concurrent use.
type Client struct {
	// InApp holds the in-app methods (track, traits, subscription, erase, push).
	InApp *InAppService

	apiKey     string
	baseURL    string
	timeout    time.Duration
	maxRetries int
	httpClient *http.Client

	// Overridable in tests.
	sleep  func(ctx context.Context, d time.Duration) error
	now    func() time.Time
	jitter func() float64 // in [0, 1)
}

// Option configures a Client.
type Option func(*Client)

// WithBaseURL overrides the API base URL (default DefaultBaseURL, or the
// ONCHAINSUITE_BASE_URL environment variable when set).
func WithBaseURL(u string) Option { return func(c *Client) { c.baseURL = u } }

// WithTimeout sets the per-attempt timeout (default 30 s).
func WithTimeout(d time.Duration) Option { return func(c *Client) { c.timeout = d } }

// WithMaxRetries sets how many times a failed request may be retried
// (default 2; 0 turns retrying off).
func WithMaxRetries(n int) Option {
	return func(c *Client) {
		if n < 0 {
			n = 0
		}
		c.maxRetries = n
	}
}

// WithHTTPClient supplies the *http.Client used for requests (proxies,
// custom transports). Its own Timeout still applies on top of WithTimeout.
func WithHTTPClient(hc *http.Client) Option { return func(c *Client) { c.httpClient = hc } }

// New builds a client. An empty apiKey falls back to ONCHAINSUITE_API_KEY; an
// error is returned when neither is set.
func New(apiKey string, opts ...Option) (*Client, error) {
	key := strings.TrimSpace(apiKey)
	if key == "" {
		key = strings.TrimSpace(os.Getenv("ONCHAINSUITE_API_KEY"))
	}
	if key == "" {
		return nil, invalidArg("pass a secret API key (sk_live_… / sk_test_…) or set ONCHAINSUITE_API_KEY")
	}
	c := &Client{
		apiKey:     key,
		baseURL:    DefaultBaseURL,
		timeout:    defaultTimeout,
		maxRetries: defaultMaxRetries,
		httpClient: http.DefaultClient,
		sleep:      sleepCtx,
		now:        time.Now,
		jitter:     rand.Float64,
	}
	if env := strings.TrimSpace(os.Getenv("ONCHAINSUITE_BASE_URL")); env != "" {
		c.baseURL = env
	}
	for _, o := range opts {
		o(c)
	}
	if c.httpClient == nil {
		c.httpClient = http.DefaultClient
	}
	if c.timeout <= 0 {
		c.timeout = defaultTimeout
	}
	c.baseURL = strings.TrimRight(c.baseURL, "/")
	c.InApp = &InAppService{c: c}
	return c, nil
}

func sleepCtx(ctx context.Context, d time.Duration) error {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}

type request struct {
	method       string
	path         string // already percent-encoded
	body         any    // nil: no body
	safeToRepeat bool
}

// do sends the request with retries and returns the unwrapped `data` as raw JSON.
func (c *Client) do(ctx context.Context, r request) (json.RawMessage, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	var payload []byte
	if r.body != nil {
		var err error
		payload, err = json.Marshal(r.body)
		if err != nil {
			return nil, invalidArg("request body is not JSON-encodable: %v", err)
		}
	}
	url := c.baseURL + r.path

	for attempt := 0; ; attempt++ {
		data, apiErr := c.once(ctx, r.method, url, payload)
		if apiErr == nil {
			return data, nil
		}
		if ctx.Err() != nil || attempt >= c.maxRetries || !c.retryable(apiErr, r.safeToRepeat) {
			return nil, apiErr
		}
		if err := c.sleep(ctx, c.delay(apiErr, attempt)); err != nil {
			return nil, apiErr
		}
	}
}

func (c *Client) retryable(e *Error, safe bool) bool {
	if e.Status == 429 {
		return true
	}
	if !safe {
		return false
	}
	return e.Status >= 500 || e.Code == "NETWORK_ERROR" || e.Code == "TIMEOUT"
}

func (c *Client) delay(e *Error, attempt int) time.Duration {
	if e.HasRetryAfter {
		if e.RetryAfter > maxRetryAfter {
			return maxRetryAfter
		}
		return e.RetryAfter
	}
	base := 500 * time.Millisecond << uint(attempt)
	if base > maxBackoff || base <= 0 {
		base = maxBackoff
	}
	return time.Duration(float64(base) * (0.75 + c.jitter()*0.5))
}

func (c *Client) once(ctx context.Context, method, url string, payload []byte) (json.RawMessage, *Error) {
	actx, cancel := context.WithTimeout(ctx, c.timeout)
	defer cancel()

	var body io.Reader
	if payload != nil {
		body = bytes.NewReader(payload)
	}
	req, err := http.NewRequestWithContext(actx, method, url, body)
	if err != nil {
		return nil, &Error{Code: "NETWORK_ERROR", Message: "could not build request: " + err.Error(), cause: err}
	}
	req.Header.Set("Authorization", "Bearer "+c.apiKey)
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", userAgent)
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}

	res, err := c.httpClient.Do(req)
	if err != nil {
		return nil, transportError(actx, err, c.timeout)
	}
	defer res.Body.Close()
	raw, err := io.ReadAll(res.Body)
	if err != nil {
		return nil, transportError(actx, err, c.timeout)
	}
	if res.StatusCode < 200 || res.StatusCode > 299 {
		return nil, errorFromResponse(res.StatusCode, raw, res.Header, c.now())
	}
	return unwrapEnvelope(raw), nil
}

func transportError(actx context.Context, err error, timeout time.Duration) *Error {
	var ne interface{ Timeout() bool }
	if errors.Is(actx.Err(), context.DeadlineExceeded) || errors.Is(err, context.DeadlineExceeded) ||
		(errors.As(err, &ne) && ne.Timeout()) {
		return &Error{Code: "TIMEOUT", Message: "request timed out after " + timeout.String(), cause: err}
	}
	// *url.Error messages hold the method and URL, never headers, so the key
	// cannot leak through them.
	return &Error{Code: "NETWORK_ERROR", Message: "network error: " + err.Error(), cause: err}
}

// unwrapEnvelope returns `data` from `{ "success": …, "data": … }`, or the body
// as it is when it has no envelope. An empty body yields nil.
func unwrapEnvelope(raw []byte) json.RawMessage {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil
	}
	var env map[string]json.RawMessage
	if json.Unmarshal(trimmed, &env) == nil {
		_, hasSuccess := env["success"]
		data, hasData := env["data"]
		if hasSuccess && hasData {
			return data
		}
	}
	return json.RawMessage(trimmed)
}

// decodeMap decodes data into a map; a non-object (or empty) answer gives nil.
func decodeMap(data json.RawMessage) map[string]any {
	if len(data) == 0 {
		return nil
	}
	var m map[string]any
	if json.Unmarshal(data, &m) != nil {
		return nil
	}
	return m
}
