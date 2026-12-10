package onchainsuite

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

type vectorFile struct {
	UserToken struct {
		SigningSecret string `json:"signingSecret"`
		Cases         []struct {
			UserID    string `json:"userId"`
			Iat       int64  `json:"iat"`
			ExpiresIn int64  `json:"expiresIn"`
			Token     string `json:"token"`
		} `json:"cases"`
		Reject []struct {
			UserID        string  `json:"userId"`
			SigningSecret *string `json:"signingSecret"`
			ExpiresIn     *int64  `json:"expiresIn"`
			Reason        string  `json:"reason"`
		} `json:"reject"`
	} `json:"userToken"`
	Webhook struct {
		Secret           string `json:"secret"`
		ToleranceSeconds int64  `json:"toleranceSeconds"`
		Body             string `json:"body"`
		Valid            []struct {
			Header string `json:"header"`
			Now    int64  `json:"now"`
		} `json:"valid"`
		Invalid []struct {
			Header string `json:"header"`
			Now    int64  `json:"now"`
			Reason string `json:"reason"`
		} `json:"invalid"`
	} `json:"webhook"`
}

func loadVectors(t *testing.T) vectorFile {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "contract", "vectors.json"))
	if err != nil {
		t.Fatalf("read vectors: %v", err)
	}
	var v vectorFile
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatalf("parse vectors: %v", err)
	}
	if len(v.UserToken.Cases) == 0 || len(v.Webhook.Valid) == 0 || len(v.Webhook.Invalid) == 0 {
		t.Fatal("vectors file has no cases")
	}
	return v
}

func TestVectorsUserToken(t *testing.T) {
	v := loadVectors(t)
	for _, c := range v.UserToken.Cases {
		got, err := CreateUserToken(c.UserID, v.UserToken.SigningSecret,
			WithExpiresIn(time.Duration(c.ExpiresIn)*time.Second), WithNow(time.Unix(c.Iat, 0)))
		if err != nil {
			t.Fatalf("%q: %v", c.UserID, err)
		}
		if got != c.Token {
			t.Errorf("%q:\n got  %s\n want %s", c.UserID, got, c.Token)
		}
	}
}

func TestVectorsUserTokenReject(t *testing.T) {
	v := loadVectors(t)
	for _, c := range v.UserToken.Reject {
		secret := v.UserToken.SigningSecret
		if c.SigningSecret != nil {
			secret = *c.SigningSecret
		}
		opts := []TokenOption{WithNow(time.Unix(1765368000, 0))}
		if c.ExpiresIn != nil {
			opts = append(opts, WithExpiresIn(time.Duration(*c.ExpiresIn)*time.Second))
		}
		_, err := CreateUserToken(c.UserID, secret, opts...)
		if !errors.Is(err, ErrInvalidArgument) {
			t.Errorf("%s: want ErrInvalidArgument, got %v", c.Reason, err)
		}
	}
}

func TestVectorsWebhookValid(t *testing.T) {
	v := loadVectors(t)
	tol := time.Duration(v.Webhook.ToleranceSeconds) * time.Second
	for _, c := range v.Webhook.Valid {
		ev, err := VerifyWebhook([]byte(v.Webhook.Body), c.Header, v.Webhook.Secret,
			WithTolerance(tol), WithNow(time.Unix(c.Now, 0)))
		if err != nil {
			t.Fatalf("%q: %v", c.Header, err)
		}
		if ev["id"] != "evt_1" || ev["type"] != "email.delivered" {
			t.Errorf("unexpected event %v", ev)
		}
	}
}

func TestVectorsWebhookInvalid(t *testing.T) {
	v := loadVectors(t)
	tol := time.Duration(v.Webhook.ToleranceSeconds) * time.Second
	for _, c := range v.Webhook.Invalid {
		_, err := VerifyWebhook([]byte(v.Webhook.Body), c.Header, v.Webhook.Secret,
			WithTolerance(tol), WithNow(time.Unix(c.Now, 0)))
		if !errors.Is(err, ErrWebhookVerification) {
			t.Errorf("%s: want ErrWebhookVerification, got %v", c.Reason, err)
		}
	}
}

func decodeB64(s string) (string, error) {
	b, err := base64.RawURLEncoding.DecodeString(s)
	return string(b), err
}
