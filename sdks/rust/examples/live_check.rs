//! Live check against staging. Reads ONCHAINSUITE_API_KEY,
//! ONCHAINSUITE_BASE_URL and ONCHAINSUITE_USER_SIGNING_SECRET, prints PASS or
//! FAIL per step and exits 1 on any failure. Never prints the key or secret.
//!
//! ```sh
//! cargo run --example live_check
//! ```

use std::process::ExitCode;
use std::time::{SystemTime, UNIX_EPOCH};

use onchainsuite::{create_user_token, Client, Error, PushParams, TokenOptions, TrackOptions};
use serde_json::{json, Map, Value};

fn main() -> ExitCode {
    let client = match Client::from_env() {
        Ok(c) => c,
        Err(e) => {
            println!("FAIL setup: {}", e.message());
            return ExitCode::from(1);
        }
    };
    let secret = std::env::var("ONCHAINSUITE_USER_SIGNING_SECRET").unwrap_or_default();

    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let user = format!("live-check-rust-{stamp}");
    let idem = format!("live-check-rust-{stamp}-1");
    let inapp = client.inapp();
    let mut failed = false;

    let mut step = |name: &str, result: Result<(), String>| match result {
        Ok(()) => println!("PASS {name}"),
        Err(why) => {
            failed = true;
            println!("FAIL {name}: {why}");
        }
    };

    let track = |key: &str| {
        inapp.track(
            &user,
            "live_check",
            TrackOptions {
                payload: Some(obj(json!({ "sdk": "rust" }))),
                idempotency_key: Some(key.to_string()),
                ..Default::default()
            },
        )
    };

    step("track", track(&idem).map(|_| ()).map_err(describe));
    step(
        "track again is deduplicated",
        track(&idem).map_err(describe).and_then(|v| {
            if v.get("deduplicated") == Some(&Value::Bool(true)) {
                Ok(())
            } else {
                Err(format!("expected deduplicated: true, got {v}"))
            }
        }),
    );
    step(
        "traits set",
        inapp
            .set_traits(&user, obj(json!({ "plan": "pro" })))
            .map(|_| ())
            .map_err(describe),
    );
    step(
        "traits unset",
        inapp
            .set_traits(&user, obj(json!({ "plan": null })))
            .map(|_| ())
            .map_err(describe),
    );
    step(
        "unsubscribe",
        inapp
            .set_subscription(&user, false)
            .map(|_| ())
            .map_err(describe),
    );
    step(
        "resubscribe",
        inapp
            .set_subscription(&user, true)
            .map(|_| ())
            .map_err(describe),
    );
    step(
        "email trait is refused",
        match inapp.set_traits(&user, obj(json!({ "email": "someone@example.com" }))) {
            Err(e) if e.code() == "PERSONAL_IDENTIFIER_REJECTED" => Ok(()),
            Err(e) => Err(format!(
                "expected PERSONAL_IDENTIFIER_REJECTED, got {}",
                describe(e)
            )),
            Ok(v) => Err(format!("expected an error, got {v}")),
        },
    );
    step(
        "push",
        inapp
            .push(PushParams {
                user_id: Some(user.clone()),
                title: Some("Live check".into()),
                body: Some("Rust SDK live check".into()),
                ..Default::default()
            })
            .map(|_| ())
            .map_err(describe),
    );
    step(
        "erase",
        inapp.erase_user(&user).map(|_| ()).map_err(describe),
    );
    step(
        "createUserToken",
        if secret.is_empty() {
            Err("ONCHAINSUITE_USER_SIGNING_SECRET is not set".to_string())
        } else {
            create_user_token(&user, &secret, TokenOptions::default())
                .map_err(describe)
                .and_then(|t| {
                    if t.split('.').count() == 3 {
                        Ok(())
                    } else {
                        Err("not a JWT".into())
                    }
                })
        },
    );

    if failed {
        ExitCode::from(1)
    } else {
        ExitCode::SUCCESS
    }
}

fn obj(v: Value) -> Map<String, Value> {
    v.as_object().cloned().unwrap_or_default()
}

/// Code, status and message only: errors never carry the key or secret.
fn describe(e: Error) -> String {
    format!("{} ({}): {}", e.code(), e.status(), e.message())
}
