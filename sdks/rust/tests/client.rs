//! Every in-app method against a local fake server: method, path, headers,
//! body, error mapping, retries and validation.

mod common;

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, UNIX_EPOCH};

use common::{ok, reply, FakeServer};
use onchainsuite::{Client, Error, OccurredAt, PushParams, TrackOptions};
use serde_json::{json, Map, Value};

const KEY: &str = "sk_test_fake_key_for_tests";

fn client(server: &FakeServer) -> Client {
    Client::new(KEY).base_url(&server.base_url).max_retries(0)
}

fn obj(v: Value) -> Map<String, Value> {
    v.as_object().unwrap().clone()
}

/// A client whose retry waits are recorded instead of slept.
fn recording_client(server: &FakeServer, retries: u32) -> (Client, Arc<Mutex<Vec<Duration>>>) {
    let waits = Arc::new(Mutex::new(Vec::new()));
    let w = waits.clone();
    let c = Client::new(KEY)
        .base_url(&server.base_url)
        .max_retries(retries)
        .sleep_fn(move |d| w.lock().unwrap().push(d));
    (c, waits)
}

#[test]
fn track_posts_the_event_with_standard_headers() {
    let server = FakeServer::start(vec![ok(json!({ "accepted": true, "deduplicated": false }))]);
    let out = client(&server)
        .inapp()
        .track(
            "  user_1  ",
            "plan_upgraded",
            TrackOptions {
                traits: Some(obj(json!({ "plan": "pro" }))),
                payload: Some(obj(json!({ "amount": 10 }))),
                idempotency_key: Some("idem-1".into()),
                occurred_at: Some(OccurredAt::Time(
                    UNIX_EPOCH + Duration::from_millis(1_765_368_000_123),
                )),
            },
        )
        .unwrap();
    assert_eq!(out, json!({ "accepted": true, "deduplicated": false }));

    let reqs = server.finish();
    let r = &reqs[0];
    assert_eq!(r.method, "POST");
    assert_eq!(r.path, "/api/v1/inapp/events");
    assert_eq!(r.headers["authorization"], format!("Bearer {KEY}"));
    assert_eq!(r.headers["content-type"], "application/json");
    assert_eq!(r.headers["accept"], "application/json");
    assert_eq!(
        r.headers["user-agent"],
        format!("onchainsuite-rust/{}", onchainsuite::VERSION)
    );
    assert_eq!(
        r.json(),
        json!({
            "userId": "user_1",
            "event": "plan_upgraded",
            "traits": { "plan": "pro" },
            "payload": { "amount": 10 },
            "idempotencyKey": "idem-1",
            "occurredAt": "2025-12-10T12:00:00.123Z"
        })
    );
}

#[test]
fn track_omits_unset_fields_and_stamps_the_time() {
    let server = FakeServer::start(vec![ok(json!({ "accepted": true }))]);
    client(&server)
        .inapp()
        .track("u", "signed_in", TrackOptions::default())
        .unwrap();
    let body = server.finish()[0].json();
    let o = body.as_object().unwrap();
    let mut keys: Vec<_> = o.keys().cloned().collect();
    keys.sort();
    assert_eq!(keys, ["event", "occurredAt", "userId"]);
    let at = o["occurredAt"].as_str().unwrap();
    assert_eq!(at.len(), 24, "{at}");
    assert!(at.ends_with('Z') && at.as_bytes()[19] == b'.', "{at}");
}

#[test]
fn track_passes_an_iso_string_through() {
    let server = FakeServer::start(vec![ok(json!({}))]);
    client(&server)
        .inapp()
        .track(
            "u",
            "e",
            TrackOptions {
                occurred_at: Some("2026-12-01T00:00:00.000Z".into()),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(
        server.finish()[0].json()["occurredAt"],
        "2026-12-01T00:00:00.000Z"
    );
}

#[test]
fn user_routes_encode_the_id_as_one_segment() {
    let server = FakeServer::start(vec![
        ok(json!({})),
        ok(json!({ "ok": true, "subscribed": false })),
        ok(json!({ "erased": true })),
    ]);
    let c = client(&server);
    let mut traits = Map::new();
    traits.insert("plan".into(), json!("pro"));
    traits.insert("trial".into(), Value::Null);
    c.inapp().set_traits("a/b ü", traits).unwrap();
    let sub = c.inapp().set_subscription("a/b ü", false).unwrap();
    assert_eq!(sub, json!({ "ok": true, "subscribed": false }));
    c.inapp().erase_user("a/b ü").unwrap();

    let reqs = server.finish();
    let lines: Vec<_> = reqs
        .iter()
        .map(|r| format!("{} {}", r.method, r.path))
        .collect();
    assert_eq!(
        lines,
        [
            "PATCH /api/v1/inapp/users/a%2Fb%20%C3%BC/traits",
            "PUT /api/v1/inapp/users/a%2Fb%20%C3%BC/subscription",
            "DELETE /api/v1/inapp/users/a%2Fb%20%C3%BC",
        ]
    );
    assert_eq!(
        reqs[0].json(),
        json!({ "traits": { "plan": "pro", "trial": null } })
    );
    assert_eq!(reqs[1].json(), json!({ "subscribed": false }));
    assert_eq!(reqs[1].headers["content-type"], "application/json");
    // No body on DELETE, so no Content-Type.
    assert!(reqs[2].body.is_empty());
    assert!(!reqs[2].headers.contains_key("content-type"));
    assert_eq!(reqs[2].headers["authorization"], format!("Bearer {KEY}"));
    assert_eq!(reqs[2].headers["accept"], "application/json");
}

#[test]
fn push_sends_only_the_fields_given() {
    let server = FakeServer::start(vec![ok(json!({ "ok": true })), ok(json!({ "ok": true }))]);
    let c = client(&server);
    c.inapp()
        .push(PushParams {
            user_id: Some(" u ".into()),
            title: Some("Hi".into()),
            body: Some("there".into()),
            ..Default::default()
        })
        .unwrap();
    let mut vars = BTreeMap::new();
    vars.insert("name".to_string(), "Ada".to_string());
    c.inapp()
        .push(PushParams {
            wallet_address: Some("0xabc".into()),
            template_id: Some("tpl_1".into()),
            variables: Some(vars),
            cta_label: Some("Open".into()),
            cta_url: Some("https://example.com".into()),
            ..Default::default()
        })
        .unwrap();
    let reqs = server.finish();
    assert_eq!(reqs[0].method, "POST");
    assert_eq!(reqs[0].path, "/api/v1/inapp/push");
    assert_eq!(
        reqs[0].json(),
        json!({ "userId": "u", "title": "Hi", "body": "there" })
    );
    assert_eq!(
        reqs[1].json(),
        json!({
            "walletAddress": "0xabc",
            "templateId": "tpl_1",
            "variables": { "name": "Ada" },
            "ctaLabel": "Open",
            "ctaUrl": "https://example.com"
        })
    );
}

#[test]
fn a_body_without_an_envelope_is_returned_as_is() {
    let server = FakeServer::start(vec![reply(200, r#"{"accepted":true}"#), reply(200, "")]);
    let c = client(&server);
    assert_eq!(
        c.inapp().track("u", "e", TrackOptions::default()).unwrap(),
        json!({ "accepted": true })
    );
    assert_eq!(c.inapp().erase_user("u").unwrap(), Value::Null);
    server.finish();
}

#[test]
fn error_envelope_is_mapped() {
    let server = FakeServer::start(vec![reply(
        422,
        r#"{"success":false,"error":{"code":"PERSONAL_IDENTIFIER_REJECTED","message":"traits.email is personal data","details":{"code":"PERSONAL_IDENTIFIER_REJECTED","message":"m","details":{"field":"traits.email"}}},"meta":{"requestId":"req_body"}}"#,
    )
    .header("x-request-id", "req_123")]);
    let mut traits = Map::new();
    traits.insert("email".into(), json!("a@b.co"));
    let err = client(&server).inapp().set_traits("u", traits).unwrap_err();
    assert_eq!(err.status(), 422);
    assert_eq!(err.code(), "PERSONAL_IDENTIFIER_REJECTED");
    assert_eq!(err.message(), "traits.email is personal data");
    assert_eq!(err.details(), Some(&json!({ "field": "traits.email" })));
    // body.meta.requestId wins over the header.
    assert_eq!(err.request_id(), Some("req_body"));
    assert_eq!(err.retry_after(), None);
    assert!(matches!(err, Error::Api(_)));
    assert!(!err.to_string().contains(KEY));
    server.finish();
}

#[test]
fn fallback_codes_and_messages() {
    let cases: Vec<(u16, &str, &str, &str)> = vec![
        (
            400,
            r#"{"message":["a must be set","b is bad"]}"#,
            "HTTP_ERROR",
            "a must be set; b is bad",
        ),
        (401, "", "UNAUTHORIZED", "Request failed with status 401"),
        (
            403,
            r#"{"error":{"code":""}}"#,
            "FORBIDDEN",
            "Request failed with status 403",
        ),
        (
            404,
            r#"{"message":"No such user"}"#,
            "NOT_FOUND",
            "No such user",
        ),
        (
            409,
            r#"{"error":{"message":["x","y"]}}"#,
            "HTTP_ERROR",
            "x; y",
        ),
        (422, "{}", "HTTP_ERROR", "Request failed with status 422"),
        (
            418,
            "not json",
            "HTTP_ERROR",
            "Request failed with status 418",
        ),
        (
            500,
            "{}",
            "INTERNAL_ERROR",
            "Request failed with status 500",
        ),
        (
            503,
            r#"{"error":{"code":"SEND_UNAVAILABLE","message":"try later"}}"#,
            "SEND_UNAVAILABLE",
            "try later",
        ),
    ];
    let server = FakeServer::start(cases.iter().map(|(s, b, _, _)| reply(*s, b)).collect());
    let c = client(&server);
    for (status, _, code, message) in &cases {
        let err = c.inapp().erase_user("u").unwrap_err();
        assert_eq!(err.status(), *status);
        assert_eq!(err.code(), *code, "status {status}");
        assert_eq!(err.message(), *message, "status {status}");
    }
    server.finish();
}

#[test]
fn rate_limit_is_retried_after_the_header() {
    let server = FakeServer::start(vec![
        reply(
            429,
            r#"{"error":{"code":"RATE_LIMITED","message":"slow down"}}"#,
        )
        .header("Retry-After", "2"),
        ok(json!({ "ok": true })),
    ]);
    let (c, waits) = recording_client(&server, 2);
    // set_subscription is not "safe to repeat", but a 429 is always retried.
    let out = c.inapp().set_subscription("u", true).unwrap();
    assert_eq!(out, json!({ "ok": true }));
    assert_eq!(*waits.lock().unwrap(), [Duration::from_secs(2)]);
    let reqs = server.finish();
    assert_eq!(reqs.len(), 2);
    assert_eq!(reqs[0].body, reqs[1].body);
}

#[test]
fn header_request_id_is_used_when_the_body_has_none() {
    let server = FakeServer::start(vec![reply(404, "{}").header("x-request-id", "req_h")]);
    let err = client(&server).inapp().erase_user("u").unwrap_err();
    assert_eq!(err.request_id(), Some("req_h"));
    server.finish();
}

#[test]
fn retry_after_as_an_http_date_is_honoured() {
    let server = FakeServer::start(vec![
        reply(429, "{}").header("Retry-After", "Thu, 01 Jan 1970 00:00:00 GMT"),
        ok(json!({})),
    ]);
    let (c, waits) = recording_client(&server, 1);
    c.inapp().erase_user("u").unwrap();
    // A date in the past means "now": wait 0 s.
    assert_eq!(*waits.lock().unwrap(), [Duration::from_secs(0)]);
    server.finish();
}

#[test]
fn retry_after_wait_is_capped_at_30s() {
    let server = FakeServer::start(vec![
        reply(429, "{}").header("Retry-After", "3600"),
        ok(json!({})),
    ]);
    let (c, waits) = recording_client(&server, 1);
    c.inapp().erase_user("u").unwrap();
    assert_eq!(*waits.lock().unwrap(), [Duration::from_secs(30)]);
    server.finish();
}

#[test]
fn rate_limit_gives_up_after_max_retries() {
    let server = FakeServer::start(vec![
        reply(429, "{}").header("Retry-After", "1"),
        reply(429, "{}").header("Retry-After", "1"),
        reply(429, "{}").header("Retry-After", "7"),
    ]);
    let (c, waits) = recording_client(&server, 2);
    let err = c.inapp().erase_user("u").unwrap_err();
    assert_eq!(err.status(), 429);
    assert_eq!(err.code(), "RATE_LIMITED");
    assert_eq!(err.retry_after(), Some(7));
    assert_eq!(waits.lock().unwrap().len(), 2);
    assert_eq!(server.finish().len(), 3);
}

#[test]
fn track_retries_a_5xx_with_the_same_occurred_at_and_backoff() {
    let server = FakeServer::start(vec![
        reply(503, "{}"),
        reply(500, "{}"),
        ok(json!({ "accepted": true })),
    ]);
    let (c, waits) = recording_client(&server, 2);
    c.inapp().track("u", "e", TrackOptions::default()).unwrap();
    let w = waits.lock().unwrap().clone();
    assert_eq!(w.len(), 2);
    assert!(
        w[0] >= Duration::from_millis(375) && w[0] <= Duration::from_millis(625),
        "{w:?}"
    );
    assert!(
        w[1] >= Duration::from_millis(750) && w[1] <= Duration::from_millis(1250),
        "{w:?}"
    );
    let reqs = server.finish();
    assert_eq!(reqs.len(), 3);
    let at = reqs[0].json()["occurredAt"].clone();
    assert!(reqs.iter().all(|r| r.json()["occurredAt"] == at));
}

#[test]
fn unsafe_calls_do_not_retry_a_5xx() {
    let server = FakeServer::start(vec![reply(500, "{}")]);
    let (c, waits) = recording_client(&server, 2);
    let err = c
        .inapp()
        .push(PushParams {
            user_id: Some("u".into()),
            title: Some("t".into()),
            ..Default::default()
        })
        .unwrap_err();
    assert_eq!(err.code(), "INTERNAL_ERROR");
    assert!(waits.lock().unwrap().is_empty());
    assert_eq!(server.finish().len(), 1);
}

#[test]
fn network_failure_maps_to_network_error() {
    // Bind then drop: nothing listens on the port any more.
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let c = Client::new(KEY)
        .base_url(format!("http://127.0.0.1:{port}/api/v1"))
        .max_retries(0);
    let err = c.inapp().erase_user("u").unwrap_err();
    assert_eq!(err.code(), "NETWORK_ERROR");
    assert_eq!(err.status(), 0);
    assert!(!err.to_string().contains(KEY));
}

#[test]
fn a_slow_server_maps_to_timeout() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let t = std::thread::spawn(move || {
        let (_s, _) = listener.accept().unwrap();
        std::thread::sleep(Duration::from_millis(800));
    });
    let c = Client::new(KEY)
        .base_url(format!("http://{addr}/api/v1"))
        .timeout(Duration::from_millis(150))
        .max_retries(0);
    let err = c.inapp().erase_user("u").unwrap_err();
    assert_eq!(err.code(), "TIMEOUT");
    t.join().unwrap();
}

#[test]
fn validation_happens_before_any_request() {
    // Nothing listens here: a request would fail with NETWORK_ERROR instead.
    let c = Client::new(KEY)
        .base_url("http://127.0.0.1:9/api/v1")
        .max_retries(0);
    let long = "x".repeat(257);
    let checks: Vec<Result<Value, Error>> = vec![
        c.inapp().track("   ", "e", TrackOptions::default()),
        c.inapp().track(&long, "e", TrackOptions::default()),
        c.inapp().set_traits("", Map::new()),
        c.inapp().set_subscription(" ", true),
        c.inapp().erase_user(&long),
        c.inapp().push(PushParams {
            title: Some("t".into()),
            ..Default::default()
        }),
        c.inapp().push(PushParams {
            user_id: Some("u".into()),
            wallet_address: Some("0x1".into()),
            ..Default::default()
        }),
        c.inapp().push(PushParams {
            user_id: Some("  ".into()),
            wallet_address: Some(" ".into()),
            ..Default::default()
        }),
        c.inapp().push(PushParams {
            user_id: Some(long.clone()),
            ..Default::default()
        }),
        Client::new("")
            .base_url("http://127.0.0.1:9")
            .inapp()
            .erase_user("u"),
    ];
    for (i, r) in checks.into_iter().enumerate() {
        let err = r.unwrap_err();
        assert!(err.is_validation(), "check {i}: {err}");
        assert_eq!(err.code(), "VALIDATION_ERROR");
    }
    // 256 characters (multi-byte included) is still fine for the token signer.
    let ok_id = "ü".repeat(256);
    assert!(onchainsuite::create_user_token(&ok_id, "uis_test_x", Default::default()).is_ok());
}

#[test]
fn debug_output_hides_the_key() {
    let c = Client::new(KEY);
    assert!(!format!("{c:?}").contains(KEY));
}
