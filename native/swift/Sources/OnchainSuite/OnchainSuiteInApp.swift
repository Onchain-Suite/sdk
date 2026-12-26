import Foundation

import Combine


/// OnchainSuite in-app messages for iOS: sign a user in, keep a live
/// connection, hold the messages for your UI and report what the user did.
///
/// It is an `ObservableObject`, so SwiftUI views can read `status`,
/// `identity` and `messages` directly. The package ships no UI.
///
/// ```swift
/// let inApp = OnchainSuiteInApp(configuration: .init(
///     publishableKey: "pk_live_...",
///     apiBaseURL: URL(string: "https://api.onchainsuite.com")!,
///     appId: Bundle.main.bundleIdentifier!
/// ))
/// try await inApp.identify(userId: user.id, userToken: tokenFromYourServer)
/// ```
@MainActor
public final class OnchainSuiteInApp: ObservableObject {
    public struct Configuration {
        /// Your workspace's `pk_live_…` or `pk_test_…` key.
        public var publishableKey: String
        /// The API host, without `/api/v1`.
        public var apiBaseURL: URL
        /// Your bundle identifier. Sent as `Origin: app://<appId>`; the workspace
        /// must allow it under Settings › In-app.
        public var appId: String
        /// Signs a wallet challenge: `(message, walletAddress) -> signature`.
        /// Needed only for `start(walletAddress:)`.
        public var signMessage: ((String, String) async throws -> String)?
        /// Most messages kept; the oldest are dropped first.
        public var maxMessages: Int
        /// The session used for HTTP and the WebSocket.
        public var urlSession: URLSession
        /// How long `identify` and `start` wait for the live connection before
        /// returning. They return either way; `status` tells you which.
        public var connectTimeout: TimeInterval

        public init(
            publishableKey: String,
            apiBaseURL: URL,
            appId: String,
            signMessage: ((String, String) async throws -> String)? = nil,
            maxMessages: Int = 50,
            urlSession: URLSession = .shared,
            connectTimeout: TimeInterval = 8
        ) {
            self.publishableKey = publishableKey
            self.apiBaseURL = apiBaseURL
            self.appId = appId
            self.signMessage = signMessage
            self.maxMessages = maxMessages
            self.urlSession = urlSession
            self.connectTimeout = connectTimeout
        }
    }

    public static let version = "0.1.0"

    /// Connection state.
    @Published public private(set) var status: ConnectionStatus = .idle
    /// Who is signed in, or nil.
    @Published public private(set) var identity: Identity?
    /// Received messages, oldest first, without expired or dismissed ones.
    @Published public private(set) var messages: [InAppMessage] = []
    /// The last connection or sign-in error, if any.
    @Published public private(set) var lastError: Error?

    /// Called for each new message, after it is added to `messages`. For UIKit
    /// apps that do not observe `messages`.
    public var onMessage: ((InAppMessage) -> Void)?

    /// Called when the session can no longer be renewed (after 7 days, or ended
    /// on the server). The user is signed out here: call `identify` or `start` again.
    public var onSessionEnded: (() -> Void)?

    private let config: Configuration
    private let api: APIClient
    private let makeTransport: TransportFactory
    private let now: () -> Date

    private var socket: SocketIOConnection?
    private var session: SessionKeeper?
    private var seen = Set<String>()
    private var viewed = Set<String>()
    /// Bumped on every sign-in and reset, so a stale sign-in cannot win.
    private var generation = 0
    private var expiryTask: Task<Void, Never>?
    private var connectWaiters: [CheckedContinuation<Void, Never>] = []

    public convenience init(configuration: Configuration) {
        let session = configuration.urlSession
        self.init(
            configuration: configuration,
            makeTransport: { URLSessionWebSocketTransport(request: $0, session: session) },
            now: Date.init
        )
    }

    init(configuration: Configuration, makeTransport: @escaping TransportFactory, now: @escaping () -> Date) {
        self.config = configuration
        self.makeTransport = makeTransport
        self.now = now
        self.api = APIClient(
            baseURL: configuration.apiBaseURL,
            publishableKey: configuration.publishableKey,
            origin: "app://\(configuration.appId)",
            session: configuration.urlSession,
            userAgent: "onchainsuite-swift/\(Self.version)"
        )
    }

    // MARK: - Sign in and out

    /// Signs in a user without a wallet. `userToken` is signed on your server
    /// with your user signing secret (`createUserToken` in any OnchainSuite
    /// server SDK), never in the app. A previous session is closed first.
    public func identify(userId: String, userToken: String) async throws {
        let id = userId.trimmingCharacters(in: .whitespacesAndNewlines)
        let token = userToken.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !id.isEmpty else { throw Self.usage("identify(): userId is required") }
        guard !token.isEmpty else {
            throw Self.usage("identify(): userToken is required: sign one on your server with your user signing secret")
        }
        try await signIn(.user(userId: id)) {
            let data = try await self.api.publicPost("/api/v1/inapp/identify", ["userId": id, "userToken": token, "renewable": true])
            return try self.api.grant(from: data)
        }
    }

    /// Signs in a wallet: asks the API for a challenge, signs it with
    /// `configuration.signMessage`, and opens the live connection.
    public func start(walletAddress: String) async throws {
        let wallet = walletAddress.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !wallet.isEmpty else { throw Self.usage("start(): a wallet address is required") }
        guard let sign = config.signMessage else {
            throw Self.usage("start(): set Configuration.signMessage to sign in a wallet")
        }
        try await signIn(.wallet(address: wallet)) {
            let challenge = try await self.api.publicPost("/api/v1/inapp/challenge", ["walletAddress": wallet])
            guard let message = challenge["message"] as? String else {
                throw OnchainSuiteError(status: 0, code: "BAD_RESPONSE", message: "The API returned no challenge")
            }
            let signature = try await sign(message, wallet)
            let data = try await self.api.publicPost(
                "/api/v1/inapp/verify", ["walletAddress": wallet, "signature": signature, "renewable": true]
            )
            return try self.api.grant(from: data)
        }
    }

    /// Closes the session and clears messages. Unregister the device's push
    /// token first (`unregisterDevice`), while the session is still signed in.
    public func reset() async {
        generation += 1
        closeSession()
        identity = nil
        messages = []
        lastError = nil
        status = .idle
    }

    // MARK: - Messages

    /// Reports `viewed`. Only the first call per message reports.
    public func markViewed(_ deliveryId: String) {
        guard let message = find(deliveryId), !viewed.contains(deliveryId) else { return }
        viewed.insert(deliveryId)
        report(message, .viewed)
    }

    /// Reports `dismissed` and removes the message.
    public func dismiss(_ deliveryId: String) {
        guard let message = find(deliveryId) else { return }
        report(message, .dismissed)
        messages.removeAll { $0.deliveryId == deliveryId }
        scheduleExpiry()
    }

    /// Reports `clicked` and returns the CTA URL for you to open (for example
    /// with SwiftUI's `openURL`). Does not remove the message.
    @discardableResult
    public func click(_ deliveryId: String) -> URL? {
        guard let message = find(deliveryId) else { return nil }
        report(message, .clicked)
        return message.cta?.url
    }

    /// Drops expired messages now. Also runs on a timer.
    public func pruneExpired() {
        let t = now()
        let live = messages.filter { ($0.expiresAt ?? .distantFuture) > t }
        if live.count != messages.count { messages = live }
        scheduleExpiry()
    }

    // MARK: - Push

    /// Registers this device's APNs token for the signed-in user. Call it on
    /// every launch from `application(_:didRegisterForRemoteNotificationsWithDeviceToken:)`:
    /// tokens rotate, and re-registering is how a new one is noticed.
    public func registerDevice(token: Data) async throws {
        try await registerDevice(token: Self.hex(token))
    }

    /// Registers an APNs token already in hex.
    public func registerDevice(token: String) async throws {
        guard let session else {
            throw Self.usage("Call identify() or start() before registerDevice()")
        }
        let trimmed = token.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { throw Self.usage("A device token is required") }
        try await api.sessionCall(
            "/api/v1/inapp/push/device", method: "POST", token: await session.fresh(),
            ["token": trimmed, "platform": "ios", "appId": config.appId]
        )
    }

    /// Stops OS notifications to this device. Call before `reset()` on logout.
    public func unregisterDevice(token: Data) async throws {
        try await unregisterDevice(token: Self.hex(token))
    }

    public func unregisterDevice(token: String) async throws {
        guard let session else { return }
        let trimmed = token.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        try await api.sessionCall("/api/v1/inapp/push", method: "DELETE", token: await session.fresh(), ["token": trimmed])
    }

    // MARK: - internals

    private func signIn(_ who: Identity, authenticate: () async throws -> APIClient.SessionGrant) async throws {
        generation += 1
        let gen = generation
        closeSession()
        identity = who
        messages = []
        lastError = nil
        status = .connecting
        do {
            let grant = try await authenticate()
            guard gen == generation else { return }
            try openSocket(grant, gen: gen)
            await waitForConnect(gen: gen)
            // The server refused the live connection (app ID not allowed, bad
            // token): fail the sign-in rather than return a dead session.
            if gen == generation, status == .error || status == .disconnected,
               let refused = lastError {
                closeSession()
                throw refused
            }
        } catch {
            if gen == generation {
                identity = nil
                lastError = error
                status = .error
            }
            throw error
        }
    }

    private func openSocket(_ grant: APIClient.SessionGrant, gen: Int) throws {
        guard let url = socketURL(wsUrl: grant.wsUrl, apiBaseURL: config.apiBaseURL) else {
            throw OnchainSuiteError(status: 0, code: "BAD_RESPONSE", message: "Bad gateway URL: \(grant.wsUrl)")
        }
        let session = SessionKeeper(grant: grant, api: api, now: now)
        self.session = session
        let socket = SocketIOConnection(
            url: url,
            headers: ["Origin": "app://\(config.appId)", "User-Agent": "onchainsuite-swift/\(Self.version)"],
            auth: ["token": grant.token],
            makeTransport: makeTransport
        )
        session.onRenewed = { [weak self, weak socket] token in
            guard let self, let socket, gen == self.generation else { return }
            socket.auth = ["token": token]
            if socket.isConnected {
                socket.emit("RENEW", ["token": token])
            } else if socket.stopped {
                socket.connect()
            }
        }
        session.onEnded = { [weak self] in
            guard let self, gen == self.generation else { return }
            self.sessionEnded()
        }
        socket.beforeReconnect = { [weak session] in await session?.fresh() }
        socket.onConnect = { [weak self, weak socket] in
            guard let self, let socket, gen == self.generation else { return }
            var register = [String: Any]()
            if case .wallet(let address) = self.identity { register["walletAddress"] = address }
            // The gateway accepts the socket first and checks the session and
            // app ID after, closing it if they fail. Its REGISTER reply is the
            // proof the session was accepted, so that is when we are connected.
            socket.emit("REGISTER", register) { [weak self] _ in
                guard let self, gen == self.generation else { return }
                self.status = .connected
                self.lastError = nil
                self.resumeWaiters()
            }
        }
        socket.onDisconnect = { [weak self, weak session] reason in
            guard let self, gen == self.generation, self.identity != nil else { return }
            self.status = .disconnected
            // Renewing opens the connection again, or says the session has ended.
            if reason == .serverDisconnect, let session, session.checkAfterClose() {
                Task { await session.fresh() }
                return
            }
            if reason == .serverDisconnect {
                self.lastError = OnchainSuiteError(
                    status: 0, code: "SERVER_DISCONNECT",
                    message: "The server closed the session. Check that app://\(self.config.appId) is an allowed origin for this key's environment."
                )
                self.resumeWaiters()
            }
        }
        socket.onConnectError = { [weak self] message in
            guard let self, gen == self.generation else { return }
            self.status = .error
            self.lastError = OnchainSuiteError(status: 0, code: "CONNECT_ERROR", message: message)
            self.resumeWaiters()
        }
        socket.onEvent = { [weak self] name, payload in
            guard let self, gen == self.generation, name == "PUSH",
                  let json = payload as? [String: Any],
                  let message = InAppMessage(json: json) else { return }
            self.receive(message)
        }
        self.socket = socket
        socket.connect()
    }

    private func waitForConnect(gen: Int) async {
        guard status == .connecting else { return }
        let timeout = config.connectTimeout
        let timer = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(timeout * 1_000_000_000))
            guard !Task.isCancelled else { return }
            self?.resumeWaiters()
        }
        await withCheckedContinuation { connectWaiters.append($0) }
        timer.cancel()
    }

    private func resumeWaiters() {
        let waiters = connectWaiters
        connectWaiters = []
        waiters.forEach { $0.resume() }
    }

    private func receive(_ message: InAppMessage) {
        guard !seen.contains(message.deliveryId) else { return }
        seen.insert(message.deliveryId)
        report(message, .delivered)
        let t = now()
        guard (message.expiresAt ?? .distantFuture) > t else { return }
        var next = messages.filter { ($0.expiresAt ?? .distantFuture) > t }
        next.append(message)
        if next.count > max(1, config.maxMessages) {
            next.removeFirst(next.count - max(1, config.maxMessages))
        }
        messages = next
        scheduleExpiry()
        onMessage?(message)
    }

    private func report(_ message: InAppMessage, _ type: InteractionType) {
        var event: [String: Any] = [
            "campaignRunId": message.campaignRunId,
            "deliveryId": message.deliveryId,
            "type": type.rawValue,
        ]
        if case .wallet(let address) = identity { event["walletAddress"] = address }
        socket?.emit("EVENT", event)
    }

    private func find(_ deliveryId: String) -> InAppMessage? {
        messages.first { $0.deliveryId == deliveryId }
    }

    private func scheduleExpiry() {
        expiryTask?.cancel()
        expiryTask = nil
        guard let next = messages.compactMap(\.expiresAt).min() else { return }
        let delay = min(max(0, next.timeIntervalSince(now())) + 0.005, 86_400)
        expiryTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
            guard !Task.isCancelled else { return }
            self?.pruneExpired()
        }
    }

    private func sessionEnded() {
        generation += 1
        closeSession()
        identity = nil
        messages = []
        lastError = OnchainSuiteError(
            status: 401, code: "SESSION_ENDED", message: "The session has ended: sign in again"
        )
        status = .idle
        onSessionEnded?()
    }

    private func closeSession() {
        socket?.disconnect()
        socket = nil
        session?.close()
        session = nil
        seen.removeAll()
        viewed.removeAll()
        expiryTask?.cancel()
        expiryTask = nil
        resumeWaiters()
    }

    static func hex(_ data: Data) -> String {
        data.map { String(format: "%02x", $0) }.joined()
    }

    static func usage(_ message: String) -> OnchainSuiteError {
        OnchainSuiteError(status: 0, code: "INVALID_ARGUMENT", message: message)
    }
}
