//! `client.inapp()`: in-app events and messages for web2 users (no wallet),
//! addressed by YOUR user ID. OnchainSuite stores only a keyed hash of the ID.
//!
//! Personal data is refused: traits and payloads with email, phone, name or
//! address fields are rejected with `PERSONAL_IDENTIFIER_REJECTED`. An
//! `sk_test_` key validates every call and writes nothing.

use std::collections::BTreeMap;
use std::time::SystemTime;

use serde::Serialize;
use serde_json::{Map, Value};

use crate::client::Client;
use crate::error::Error;
use crate::util::{encode_segment, iso8601, require_user_id};

/// When an event happened: an ISO 8601 string, or a [`SystemTime`] that is
/// converted to ISO 8601 UTC with milliseconds.
#[derive(Debug, Clone, PartialEq)]
pub enum OccurredAt {
    /// Sent as given.
    Iso(String),
    /// Converted to `YYYY-MM-DDTHH:MM:SS.mmmZ`.
    Time(SystemTime),
}

impl OccurredAt {
    fn to_iso(&self) -> String {
        match self {
            OccurredAt::Iso(s) => s.clone(),
            OccurredAt::Time(t) => iso8601(*t),
        }
    }
}

impl From<SystemTime> for OccurredAt {
    fn from(t: SystemTime) -> Self {
        OccurredAt::Time(t)
    }
}
impl From<String> for OccurredAt {
    fn from(s: String) -> Self {
        OccurredAt::Iso(s)
    }
}
impl From<&str> for OccurredAt {
    fn from(s: &str) -> Self {
        OccurredAt::Iso(s.to_string())
    }
}

/// Optional parts of [`InApp::track`]. Every field left `None` is left out of
/// the request.
#[derive(Debug, Clone, Default)]
pub struct TrackOptions {
    /// Non-personal traits merged before the event runs (plan, country, …).
    pub traits: Option<Map<String, Value>>,
    /// Event properties journeys can branch on.
    pub payload: Option<Map<String, Value>>,
    /// Dedupe key; a repeat is answered without running anything twice.
    pub idempotency_key: Option<String>,
    /// When the event happened (at most 7 days ago). Default: now, stamped
    /// once before the first attempt so a retry dedupes.
    pub occurred_at: Option<OccurredAt>,
}

/// The message for [`InApp::push`]. Set exactly one of `user_id` and
/// `wallet_address`. Fields left `None` are not sent.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PushParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wallet_address: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    /// A saved in-app template instead of title/body.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub template_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub variables: Option<BTreeMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cta_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cta_url: Option<String>,
}

/// In-app calls. Get one with [`Client::inapp`].
#[derive(Debug, Clone, Copy)]
pub struct InApp<'a> {
    client: &'a Client,
}

impl<'a> InApp<'a> {
    pub(crate) fn new(client: &'a Client) -> Self {
        InApp { client }
    }

    /// `POST /inapp/events`: record an event for a user; matching journeys
    /// start. Safe to retry: the server dedupes on the idempotency key, or on
    /// event + user + time.
    pub fn track(&self, user_id: &str, event: &str, options: TrackOptions) -> Result<Value, Error> {
        let user_id = require_user_id(user_id, "track")?;
        // Stamped once here, before the first attempt: every retry resends it.
        let occurred_at = options
            .occurred_at
            .as_ref()
            .map(OccurredAt::to_iso)
            .unwrap_or_else(|| iso8601(SystemTime::now()));

        let mut body = Map::new();
        body.insert("userId".into(), Value::String(user_id));
        body.insert("event".into(), Value::String(event.to_string()));
        if let Some(t) = options.traits {
            body.insert("traits".into(), Value::Object(t));
        }
        if let Some(p) = options.payload {
            body.insert("payload".into(), Value::Object(p));
        }
        if let Some(k) = options.idempotency_key {
            body.insert("idempotencyKey".into(), Value::String(k));
        }
        body.insert("occurredAt".into(), Value::String(occurred_at));

        self.client
            .request("POST", "/inapp/events", Some(&Value::Object(body)), true)
    }

    /// `PATCH /inapp/users/{userId}/traits`: merge traits; a `null` value
    /// removes that trait.
    pub fn set_traits(&self, user_id: &str, traits: Map<String, Value>) -> Result<Value, Error> {
        let id = require_user_id(user_id, "setTraits")?;
        let mut body = Map::new();
        body.insert("traits".into(), Value::Object(traits));
        self.client.request(
            "PATCH",
            &format!("/inapp/users/{}/traits", encode_segment(&id)),
            Some(&Value::Object(body)),
            false,
        )
    }

    /// `PUT /inapp/users/{userId}/subscription`: `false` opts the user out of
    /// in-app messages; `true` opts them back in.
    pub fn set_subscription(&self, user_id: &str, subscribed: bool) -> Result<Value, Error> {
        let id = require_user_id(user_id, "setSubscription")?;
        let mut body = Map::new();
        body.insert("subscribed".into(), Value::Bool(subscribed));
        self.client.request(
            "PUT",
            &format!("/inapp/users/{}/subscription", encode_segment(&id)),
            Some(&Value::Object(body)),
            false,
        )
    }

    /// `DELETE /inapp/users/{userId}`: erase everything held for the user
    /// (traits, events, journeys, devices, message history). Cannot be undone.
    pub fn erase_user(&self, user_id: &str) -> Result<Value, Error> {
        let id = require_user_id(user_id, "eraseUser")?;
        self.client.request(
            "DELETE",
            &format!("/inapp/users/{}", encode_segment(&id)),
            None,
            false,
        )
    }

    /// `POST /inapp/push`: send one in-app message to a user ID or a wallet.
    pub fn push(&self, params: PushParams) -> Result<Value, Error> {
        let mut params = params;
        let user = params
            .user_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let wallet = params
            .wallet_address
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        match (user, wallet) {
            (Some(_), None) => {
                let id = require_user_id(params.user_id.as_deref().unwrap_or_default(), "push")?;
                params.user_id = Some(id);
                params.wallet_address = None;
            }
            (None, Some(w)) => {
                params.wallet_address = Some(w.to_string());
                params.user_id = None;
            }
            _ => {
                return Err(Error::validation(
                    "push(): give exactly one of userId or walletAddress",
                ))
            }
        }
        let body =
            serde_json::to_value(&params).map_err(|e| Error::validation(format!("push(): {e}")))?;
        self.client
            .request("POST", "/inapp/push", Some(&body), false)
    }
}
