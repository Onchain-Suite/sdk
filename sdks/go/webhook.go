package onchainsuite

import (
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// SignatureHeader is the header carrying the webhook signature.
const SignatureHeader = "X-OnChain-Signature"

// DefaultWebhookTolerance is how far a signature's timestamp may be from now.
const DefaultWebhookTolerance = 300 * time.Second

var (
	digitsRe = regexp.MustCompile(`^[0-9]+$`)
	v1Re     = regexp.MustCompile(`^[0-9a-fA-F]{64}$`)
)

type verifyConfig struct {
	tolerance time.Duration
	now       time.Time
}

// VerifyOption configures VerifyWebhook.
type VerifyOption interface{ applyVerify(*verifyConfig) }

type toleranceOption time.Duration

func (o toleranceOption) applyVerify(c *verifyConfig) { c.tolerance = time.Duration(o) }

// WithTolerance sets the allowed clock skew (default 300 s). A negative value
// turns the check off (not recommended: a captured delivery could be replayed).
func WithTolerance(d time.Duration) VerifyOption { return toleranceOption(d) }

// VerifyWebhook checks an OnchainSuite webhook and returns the parsed event.
//
// rawBody must be the request body exactly as received; header is the
// X-OnChain-Signature value (t=<unix>,v1=<hex>[,v1=…]). Failures wrap
// ErrWebhookVerification.
func VerifyWebhook(rawBody []byte, header, secret string, opts ...VerifyOption) (map[string]any, error) {
	if secret == "" {
		return nil, invalidArg("VerifyWebhook: the endpoint signing secret is required")
	}
	cfg := verifyConfig{tolerance: DefaultWebhookTolerance}
	for _, o := range opts {
		if o != nil {
			o.applyVerify(&cfg)
		}
	}
	if strings.TrimSpace(header) == "" {
		return nil, verifyErr("missing " + SignatureHeader + " header")
	}

	var (
		ts     int64
		tsRaw  string
		haveTS bool
		sigs   [][]byte
	)
	for _, part := range strings.Split(header, ",") {
		eq := strings.IndexByte(part, '=')
		if eq < 0 {
			continue
		}
		k := strings.TrimSpace(part[:eq])
		v := strings.TrimSpace(part[eq+1:])
		switch {
		case k == "t" && digitsRe.MatchString(v):
			n, err := strconv.ParseInt(v, 10, 64)
			if err != nil {
				continue
			}
			ts, tsRaw, haveTS = n, v, true
		case k == "v1" && v1Re.MatchString(v):
			b, _ := hex.DecodeString(v)
			sigs = append(sigs, b)
		}
	}
	if !haveTS {
		return nil, verifyErr("signature header has no timestamp (t=)")
	}
	if len(sigs) == 0 {
		return nil, verifyErr("signature header has no v1 signature")
	}

	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(tsRaw + "."))
	mac.Write(rawBody)
	expected := mac.Sum(nil)
	match := 0
	for _, s := range sigs { // every candidate, no early exit
		match |= subtle.ConstantTimeCompare(expected, s)
	}
	if match != 1 {
		return nil, verifyErr("signature does not match the payload")
	}

	if cfg.tolerance >= 0 {
		now := cfg.now
		if now.IsZero() {
			now = time.Now()
		}
		diff := math.Abs(float64(now.UnixNano())/1e9 - float64(ts))
		if diff > cfg.tolerance.Seconds() {
			return nil, verifyErr("timestamp is outside the " + cfg.tolerance.String() + " tolerance")
		}
	}

	var event map[string]any
	if err := json.Unmarshal(rawBody, &event); err != nil {
		return nil, verifyErr("payload is signed but is not a JSON object")
	}
	return event, nil
}
