//! # OnchainSuite server SDK for Rust
//!
//! A blocking client for the OnchainSuite server API: in-app events and
//! messages for web2 users, user tokens for the browser SDK, and webhook
//! verification.
//!
//! ```no_run
//! use onchainsuite::{Client, TrackOptions};
//!
//! let client = Client::from_env()?;
//! client.inapp().track("user_123", "plan_upgraded", TrackOptions::default())?;
//! # Ok::<(), onchainsuite::Error>(())
//! ```

mod client;
mod error;
mod inapp;
mod token;
mod util;
mod webhook;

pub use client::{Client, DEFAULT_BASE_URL, DEFAULT_MAX_RETRIES, DEFAULT_TIMEOUT, MAX_RETRY_AFTER};
pub use error::{ApiError, Error, VALIDATION_ERROR, WEBHOOK_VERIFICATION_FAILED};
pub use inapp::{InApp, OccurredAt, PushParams, TrackOptions};
pub use token::{create_user_token, TokenOptions, DEFAULT_TOKEN_TTL_SECS, MAX_TOKEN_TTL_SECS};
pub use util::{iso8601, MAX_USER_ID_CHARS};
pub use webhook::{verify_webhook, VerifyOptions, DEFAULT_TOLERANCE_SECS, SIGNATURE_HEADER};

/// The crate version, also sent in the `User-Agent` header.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");
