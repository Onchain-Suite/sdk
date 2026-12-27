import Foundation

/// One signed-in session: holds the current token and swaps it for a new one
/// before it runs out, so nobody is asked to sign in again while the app is used.
///
/// Tokens stay in memory only. A server that cannot renew sends no renewal
/// token, and the session then simply keeps the token it has.
@MainActor
final class SessionKeeper {
    private(set) var token: String
    /// A new token is ready; the live connection needs it too.
    var onRenewed: ((String) -> Void)?
    /// Renewing is refused for good: the person has to sign in again.
    var onEnded: (() -> Void)?

    private let api: APIClient
    private let now: () -> Date
    private let retryDelay: (Int) -> TimeInterval
    private var renewalToken: String?
    private var renewAt = Date.distantFuture
    private var expiresAt = Date.distantFuture
    private var grantedAt = Date.distantPast
    private var timer: Task<Void, Never>?
    private var inFlight: Task<Void, Never>?
    private var failures = 0
    private var closed = false

    init(
        grant: APIClient.SessionGrant,
        api: APIClient,
        now: @escaping () -> Date,
        retryDelay: @escaping (Int) -> TimeInterval = { [5, 15, 60][min($0, 2)] }
    ) {
        self.token = grant.token
        self.api = api
        self.now = now
        self.retryDelay = retryDelay
        accept(grant)
    }

    /// The server closed the connection: the token ran out while the app was
    /// suspended, or the session was ended. Renewing tells which, so the next
    /// `fresh()` does. False when there is no point in connecting again: a server
    /// that closes a brand-new session is refusing it.
    func checkAfterClose() -> Bool {
        guard renewalToken != nil else { return false }
        guard needsRenewal || now() >= grantedAt.addingTimeInterval(60) else { return false }
        renewAt = .distantPast
        return true
    }

    /// Whether the server is about to refuse this token, or already does, and it
    /// can still be renewed.
    private var needsRenewal: Bool { renewalToken != nil && now() >= expiresAt.addingTimeInterval(-5) }

    /// A token that is still good, renewed first when it is due. The timer does
    /// not run while the app is suspended, so callers ask here before using one.
    @discardableResult
    func fresh() async -> String {
        if needsRenewal || (renewalToken != nil && now() >= renewAt) { await renewNow() }
        return token
    }

    /// Stops renewing and tells the server this session is over.
    func close() {
        guard !closed else { return }
        let last = renewalToken
        stop()
        if let last { end(last) }
    }

    private func stop() {
        closed = true
        renewalToken = nil
        timer?.cancel()
        timer = nil
    }

    private func end(_ renewalToken: String) {
        let api = self.api
        Task { _ = try? await api.publicPost("/api/v1/inapp/session/end", ["renewalToken": renewalToken]) }
    }

    /// One request at a time: each renewal token works once.
    private func renewNow() async {
        if let inFlight { return await inFlight.value }
        let task = Task { await self.renewOnce() }
        inFlight = task
        await task.value
        inFlight = nil
    }

    private func renewOnce() async {
        guard let used = renewalToken, !closed else { return }
        do {
            let data = try await api.publicPost("/api/v1/inapp/session/renew", ["renewalToken": used])
            let grant = try api.grant(from: data)
            guard !closed else {
                // Signed out while this was on its way: end the session it continued.
                if let late = grant.renewalToken { end(late) }
                return
            }
            failures = 0
            token = grant.token
            accept(grant)
            onRenewed?(grant.token)
        } catch {
            guard !closed else { return }
            if (error as? OnchainSuiteError)?.status == 401 {
                stop()
                onEnded?()
                return
            }
            // Offline, or the server is busy. The same token is safe to send again.
            renewAfter(retryDelay(failures))
            failures += 1
        }
    }

    private func accept(_ grant: APIClient.SessionGrant) {
        renewalToken = grant.renewalToken
        grantedAt = now()
        guard renewalToken != nil, let life = grant.expiresIn else {
            renewAt = .distantFuture
            expiresAt = .distantFuture
            return
        }
        expiresAt = now().addingTimeInterval(life)
        // Spread out, so apps opened together do not all renew together.
        // The last tokens of a session are very short: never renew in a tight loop.
        let delay = max(life * Double.random(in: 0.7...0.8), 5)
        renewAt = now().addingTimeInterval(delay)
        renewAfter(delay)
    }

    private func renewAfter(_ seconds: TimeInterval) {
        timer?.cancel()
        timer = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
            guard !Task.isCancelled else { return }
            await self?.renewNow()
        }
    }
}
