//! Every case in ../contract/vectors.json (the shared contract).

use onchainsuite::{create_user_token, verify_webhook, TokenOptions, VerifyOptions};
use serde_json::Value;

fn vectors() -> Value {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../contract/vectors.json");
    let text = std::fs::read_to_string(path).expect("read sdks/contract/vectors.json");
    serde_json::from_str(&text).expect("vectors.json is JSON")
}

#[test]
fn user_token_cases_match() {
    let v = vectors();
    let ut = &v["userToken"];
    let secret = ut["signingSecret"].as_str().unwrap();
    let cases = ut["cases"].as_array().unwrap();
    assert!(!cases.is_empty());
    for c in cases {
        let token = create_user_token(
            c["userId"].as_str().unwrap(),
            secret,
            TokenOptions {
                expires_in: c["expiresIn"].as_i64(),
                now: c["iat"].as_i64(),
            },
        )
        .unwrap();
        assert_eq!(
            token,
            c["token"].as_str().unwrap(),
            "userId {}",
            c["userId"]
        );
    }
}

#[test]
fn user_token_rejects() {
    let v = vectors();
    let ut = &v["userToken"];
    let default_secret = ut["signingSecret"].as_str().unwrap();
    let rejects = ut["reject"].as_array().unwrap();
    assert!(!rejects.is_empty());
    for r in rejects {
        let secret = r["signingSecret"].as_str().unwrap_or(default_secret);
        let err = create_user_token(
            r["userId"].as_str().unwrap(),
            secret,
            TokenOptions {
                expires_in: r["expiresIn"].as_i64(),
                now: Some(1_765_368_000),
            },
        )
        .expect_err(r["reason"].as_str().unwrap());
        assert!(err.is_validation(), "{}: {err}", r["reason"]);
    }
}

#[test]
fn webhook_valid_cases_verify() {
    let v = vectors();
    let w = &v["webhook"];
    let body = w["body"].as_str().unwrap();
    let secret = w["secret"].as_str().unwrap();
    let tolerance = w["toleranceSeconds"].as_u64();
    let expected: Value = serde_json::from_str(body).unwrap();
    for c in w["valid"].as_array().unwrap() {
        let event = verify_webhook(
            body.as_bytes(),
            c["header"].as_str().unwrap(),
            secret,
            VerifyOptions {
                tolerance,
                now: c["now"].as_i64(),
            },
        )
        .unwrap_or_else(|e| panic!("{}: {e}", c["header"]));
        assert_eq!(event, expected);
    }
}

#[test]
fn webhook_invalid_cases_fail() {
    let v = vectors();
    let w = &v["webhook"];
    let body = w["body"].as_str().unwrap();
    let secret = w["secret"].as_str().unwrap();
    let tolerance = w["toleranceSeconds"].as_u64();
    for c in w["invalid"].as_array().unwrap() {
        let err = verify_webhook(
            body.as_bytes(),
            c["header"].as_str().unwrap(),
            secret,
            VerifyOptions {
                tolerance,
                now: c["now"].as_i64(),
            },
        )
        .expect_err(c["reason"].as_str().unwrap());
        assert!(err.is_webhook_verification(), "{}: {err}", c["reason"]);
    }
}

#[test]
fn webhook_rejects_a_tampered_body() {
    let v = vectors();
    let w = &v["webhook"];
    let body = w["body"].as_str().unwrap().replace("m_1", "m_2");
    let c = &w["valid"][0];
    let err = verify_webhook(
        body.as_bytes(),
        c["header"].as_str().unwrap(),
        w["secret"].as_str().unwrap(),
        VerifyOptions {
            tolerance: None,
            now: c["now"].as_i64(),
        },
    )
    .unwrap_err();
    assert!(err.is_webhook_verification());
}
