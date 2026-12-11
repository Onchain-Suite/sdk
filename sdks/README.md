# OnchainSuite server SDKs

Server-side packages for in-app messages to web2 users, user tokens and webhook verification. All of them follow one contract, [SPEC.md](SPEC.md), and pass the same test vectors, [contract/vectors.json](contract/vectors.json). The Node SDK at the repo root passes them too.

| Language | Folder | Package |
|---|---|---|
| Node / TypeScript | repo root | `@onchainsuite/sdk` |
| Python | [python](python) | `onchainsuite` (PyPI) |
| Go | [go](go) | `github.com/Onchain-Suite/sdk/sdks/go` |
| PHP | [php](php) | `onchainsuite/onchainsuite` (Composer) |
| Ruby | [ruby](ruby) | `onchainsuite` (RubyGems) |
| Rust | [rust](rust) | `onchainsuite` (crates.io) |
| Kotlin / Java | [kotlin](kotlin) | `com.onchainsuite:onchainsuite` (Maven) |

Each package also has `examples/live_check`, which runs the in-app calls against a real API using `ONCHAINSUITE_API_KEY`, `ONCHAINSUITE_BASE_URL` and `ONCHAINSUITE_USER_SIGNING_SECRET`.

To change behaviour: update SPEC.md and, for signing or verification changes, regenerate the vectors from the Node implementation. Every package must still pass them.
