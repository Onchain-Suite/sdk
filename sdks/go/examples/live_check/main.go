// Command live_check runs the Go SDK against a real OnchainSuite environment
// (staging). It reads ONCHAINSUITE_API_KEY, ONCHAINSUITE_BASE_URL and
// ONCHAINSUITE_USER_SIGNING_SECRET, prints PASS or FAIL per step, and exits 1
// on any failure. It never prints the key or the secret.
//
//	go run ./examples/live_check
package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strings"
	"time"

	onchainsuite "github.com/Onchain-Suite/sdk/sdks/go"
)

var failed bool

func step(name string, err error) {
	if err != nil {
		failed = true
		fmt.Printf("FAIL %s: %s\n", name, describe(err))
		return
	}
	fmt.Printf("PASS %s\n", name)
}

func describe(err error) string {
	var e *onchainsuite.Error
	if errors.As(err, &e) {
		return fmt.Sprintf("%s (status %d, request %s): %s", e.Code, e.Status, e.RequestID, e.Message)
	}
	return err.Error()
}

func main() {
	secret := os.Getenv("ONCHAINSUITE_USER_SIGNING_SECRET")
	if os.Getenv("ONCHAINSUITE_API_KEY") == "" || os.Getenv("ONCHAINSUITE_BASE_URL") == "" || secret == "" {
		fmt.Println("FAIL setup: set ONCHAINSUITE_API_KEY, ONCHAINSUITE_BASE_URL and ONCHAINSUITE_USER_SIGNING_SECRET")
		os.Exit(1)
	}
	client, err := onchainsuite.New("") // key and base URL from the environment
	if err != nil {
		step("client", err)
		os.Exit(1)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()

	stamp := time.Now().UnixNano()
	userID := fmt.Sprintf("sdk-go-live-%d", stamp)
	idem := fmt.Sprintf("sdk-go-live-idem-%d", stamp)

	// 1. track
	res, err := client.InApp.Track(ctx, userID, "sdk_live_check", &onchainsuite.TrackOptions{
		Traits:         map[string]any{"plan": "pro"},
		Payload:        map[string]any{"sdk": "go"},
		IdempotencyKey: idem,
	})
	if err == nil && !res.Accepted && !res.Deduplicated {
		err = fmt.Errorf("track was neither accepted nor deduplicated: %+v", res)
	}
	step("track", err)

	// 2. the same idempotency key comes back deduplicated
	res, err = client.InApp.Track(ctx, userID, "sdk_live_check", &onchainsuite.TrackOptions{IdempotencyKey: idem})
	if err == nil && !res.Deduplicated {
		err = fmt.Errorf("repeat was not deduplicated: %+v", res)
	}
	step("track deduplicated", err)

	// 3. traits set and unset
	_, err = client.InApp.SetTraits(ctx, userID, map[string]any{"tier": "gold", "beta": true})
	step("traits set", err)
	_, err = client.InApp.SetTraits(ctx, userID, map[string]any{"tier": nil})
	step("traits unset", err)

	// 4. unsubscribe, then resubscribe
	sub, err := client.InApp.SetSubscription(ctx, userID, false)
	if err == nil && sub.Subscribed {
		err = errors.New("still subscribed after unsubscribe")
	}
	step("unsubscribe", err)
	sub, err = client.InApp.SetSubscription(ctx, userID, true)
	if err == nil && !sub.Subscribed {
		err = errors.New("not subscribed after resubscribe")
	}
	step("resubscribe", err)

	// 5. a personal identifier is refused
	_, err = client.InApp.SetTraits(ctx, userID, map[string]any{"email": "someone@example.com"})
	var apiErr *onchainsuite.Error
	switch {
	case err == nil:
		err = errors.New("email trait was accepted")
	case errors.As(err, &apiErr) && apiErr.Code == "PERSONAL_IDENTIFIER_REJECTED":
		err = nil
	default:
		err = fmt.Errorf("want PERSONAL_IDENTIFIER_REJECTED, got %s", describe(err))
	}
	step("personal identifier rejected", err)

	// 6. push to the user
	_, err = client.InApp.Push(ctx, onchainsuite.PushParams{
		UserID: userID,
		Title:  "Go SDK live check",
		Body:   "Sent by examples/live_check.",
	})
	step("push", err)

	// 7. erase
	_, err = client.InApp.EraseUser(ctx, userID)
	step("erase", err)

	// 8. createUserToken
	token, err := onchainsuite.CreateUserToken(userID, secret, onchainsuite.WithExpiresIn(10*time.Minute))
	if err == nil && strings.Count(token, ".") != 2 {
		err = errors.New("token is not a compact JWT")
	}
	step("createUserToken", err)

	if failed {
		os.Exit(1)
	}
}
