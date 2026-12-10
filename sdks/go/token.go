package onchainsuite

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const (
	defaultTokenLifetime = 3600 * time.Second
	maxTokenLifetime     = 30 * 24 * time.Hour
	jwtHeader            = `{"alg":"HS256","typ":"JWT"}`
)

var userSecretRe = regexp.MustCompile(`^uis_(live|test)_`)

type tokenConfig struct {
	expiresIn time.Duration
	now       time.Time
}

// TokenOption configures CreateUserToken.
type TokenOption interface{ applyToken(*tokenConfig) }

type expiresInOption time.Duration

func (o expiresInOption) applyToken(c *tokenConfig) { c.expiresIn = time.Duration(o) }

// WithExpiresIn sets the token lifetime: whole seconds, from 1 s to 30 days.
// Default 1 hour.
func WithExpiresIn(d time.Duration) TokenOption { return expiresInOption(d) }

// NowOption overrides "now". It works with both CreateUserToken and VerifyWebhook.
type NowOption struct{ t time.Time }

func (o NowOption) applyToken(c *tokenConfig)   { c.now = o.t }
func (o NowOption) applyVerify(c *verifyConfig) { c.now = o.t }

// WithNow overrides the current time (tests). Usable as a TokenOption and a VerifyOption.
func WithNow(t time.Time) NowOption { return NowOption{t: t} }

// CreateUserToken signs a user token on YOUR server for the browser SDK's
// identify({ userId, userToken }). HS256 with the environment's user signing
// secret (uis_live_… / uis_test_…). Never ship the secret to a browser.
func CreateUserToken(userID, signingSecret string, opts ...TokenOption) (string, error) {
	sub, err := requireUserID(userID, "CreateUserToken")
	if err != nil {
		return "", err
	}
	if !userSecretRe.MatchString(signingSecret) {
		return "", invalidArg("CreateUserToken: pass the user signing secret (uis_live_… / uis_test_…), not an API key")
	}
	cfg := tokenConfig{expiresIn: defaultTokenLifetime}
	for _, o := range opts {
		if o != nil {
			o.applyToken(&cfg)
		}
	}
	if cfg.expiresIn < time.Second || cfg.expiresIn > maxTokenLifetime || cfg.expiresIn%time.Second != 0 {
		return "", invalidArg("CreateUserToken: expiresIn must be whole seconds, from 1 second to 30 days")
	}
	now := cfg.now
	if now.IsZero() {
		now = time.Now()
	}
	iat := now.Unix()
	exp := iat + int64(cfg.expiresIn/time.Second)

	// Written by hand so the bytes match JSON.stringify exactly: keys in
	// sub, iat, exp order, no spaces, raw UTF-8 (encoding/json would escape
	// <, >, &, U+2028 and U+2029).
	var p strings.Builder
	p.WriteString(`{"sub":`)
	writeJSONString(&p, sub)
	p.WriteString(`,"iat":`)
	p.WriteString(strconv.FormatInt(iat, 10))
	p.WriteString(`,"exp":`)
	p.WriteString(strconv.FormatInt(exp, 10))
	p.WriteString(`}`)

	enc := base64.RawURLEncoding
	signingInput := enc.EncodeToString([]byte(jwtHeader)) + "." + enc.EncodeToString([]byte(p.String()))
	mac := hmac.New(sha256.New, []byte(signingSecret))
	mac.Write([]byte(signingInput))
	return signingInput + "." + enc.EncodeToString(mac.Sum(nil)), nil
}

// writeJSONString escapes like JSON.stringify: only ", \ and control
// characters below U+0020; everything else stays raw UTF-8.
func writeJSONString(b *strings.Builder, s string) {
	const hex = "0123456789abcdef"
	b.WriteByte('"')
	for _, r := range s {
		switch r {
		case '"':
			b.WriteString(`\"`)
		case '\\':
			b.WriteString(`\\`)
		case '\b':
			b.WriteString(`\b`)
		case '\f':
			b.WriteString(`\f`)
		case '\n':
			b.WriteString(`\n`)
		case '\r':
			b.WriteString(`\r`)
		case '\t':
			b.WriteString(`\t`)
		default:
			if r < 0x20 {
				b.WriteString(`\u00`)
				b.WriteByte(hex[r>>4])
				b.WriteByte(hex[r&15])
			} else {
				b.WriteRune(r)
			}
		}
	}
	b.WriteByte('"')
}
