import Foundation

/// The WebSocket the Socket.IO layer runs on. `URLSessionWebSocketTransport` in
/// the app; a fake in tests. Callbacks arrive on the main actor.
@MainActor
protocol WebSocketTransport: AnyObject {
    var onText: ((String) -> Void)? { get set }
    /// Called once when the socket ends for any reason other than `close()`.
    var onClose: ((Error?) -> Void)? { get set }
    func connect()
    func send(_ text: String)
    func close()
}

typealias TransportFactory = @MainActor (URLRequest) -> WebSocketTransport

/// `URLSessionWebSocketTask` behind the transport protocol.
@MainActor
final class URLSessionWebSocketTransport: WebSocketTransport {
    var onText: ((String) -> Void)?
    var onClose: ((Error?) -> Void)?

    private let request: URLRequest
    private let session: URLSession
    private var task: URLSessionWebSocketTask?
    private var closed = false

    init(request: URLRequest, session: URLSession) {
        self.request = request
        self.session = session
    }

    func connect() {
        let task = session.webSocketTask(with: request)
        self.task = task
        task.resume()
        receive(task)
    }

    private func receive(_ task: URLSessionWebSocketTask) {
        task.receive { [weak self] result in
            Task { @MainActor in
                guard let self, self.task === task, !self.closed else { return }
                switch result {
                case .success(.string(let text)):
                    self.onText?(text)
                    self.receive(task)
                case .success(.data(let data)):
                    // Socket.IO binary attachments are not used by the gateway.
                    if let text = String(data: data, encoding: .utf8) { self.onText?(text) }
                    self.receive(task)
                case .success:
                    self.receive(task)
                case .failure(let error):
                    self.finish(error)
                }
            }
        }
    }

    func send(_ text: String) {
        task?.send(.string(text)) { [weak self] error in
            guard let error else { return }
            Task { @MainActor in self?.finish(error) }
        }
    }

    func close() {
        closed = true
        task?.cancel(with: .normalClosure, reason: nil)
        task = nil
    }

    private func finish(_ error: Error?) {
        guard !closed else { return }
        closed = true
        task?.cancel(with: .goingAway, reason: nil)
        task = nil
        onClose?(error)
    }
}

/// Why a connection ended, in socket.io-client's words.
enum DisconnectReason: String {
    /// The server closed the session (bad token, app ID not allowed, kicked). No reconnect.
    case serverDisconnect = "io server disconnect"
    /// `disconnect()` was called. No reconnect.
    case clientDisconnect = "io client disconnect"
    /// The socket dropped or the server stopped answering. Reconnects.
    case transportClose = "transport close"
    case pingTimeout = "ping timeout"
}

/// A minimal Socket.IO v4 client (Engine.IO protocol 4, WebSocket transport
/// only), which is all the in-app gateway needs: connect with an auth payload,
/// emit events, receive events, answer pings, reconnect with backoff.
@MainActor
final class SocketIOConnection {
    var onConnect: (() -> Void)?
    var onDisconnect: ((DisconnectReason) -> Void)?
    var onConnectError: ((String) -> Void)?
    var onEvent: ((String, Any?) -> Void)?

    private(set) var isConnected = false

    private let url: URL
    private let headers: [String: String]
    /// Sent on every connect, so set it to the newest token.
    var auth: [String: Any]
    /// Runs before each reconnect: the token may have run out in the meantime.
    var beforeReconnect: (() async -> Void)?
    private let makeTransport: TransportFactory
    private let reconnectDelay: (Int) -> TimeInterval

    private var transport: WebSocketTransport?
    /// The connection ended for good: only `connect()` opens it again.
    private(set) var stopped = false
    private var attempts = 0
    private var pingWatchdog: Task<Void, Never>?
    private var reconnectTask: Task<Void, Never>?
    private var pingDeadline: TimeInterval = 45
    private var nextAckId = 0
    private var ackHandlers: [Int: (Any?) -> Void] = [:]

    /// - Parameters:
    ///   - url: the full `ws(s)://host/path/?EIO=4&transport=websocket` URL.
    ///   - reconnectDelay: seconds to wait before reconnect attempt N (0-based).
    init(
        url: URL,
        headers: [String: String],
        auth: [String: Any],
        makeTransport: @escaping TransportFactory,
        reconnectDelay: @escaping (Int) -> TimeInterval = SocketIOConnection.defaultBackoff
    ) {
        self.url = url
        self.headers = headers
        self.auth = auth
        self.makeTransport = makeTransport
        self.reconnectDelay = reconnectDelay
    }

    /// 1 s doubling to 15 s, ±50 %, like the web SDK's socket.io-client settings.
    nonisolated static func defaultBackoff(_ attempt: Int) -> TimeInterval {
        let base = min(1.0 * pow(2.0, Double(min(attempt, 10))), 15.0)
        return max(0.25, base * Double.random(in: 0.5...1.5))
    }

    func connect() {
        stopped = false
        open()
    }

    /// Closes for good. No reconnect, no `onDisconnect` callback.
    func disconnect() {
        stopped = true
        reconnectTask?.cancel()
        reconnectTask = nil
        pingWatchdog?.cancel()
        pingWatchdog = nil
        if isConnected { transport?.send("41") }
        isConnected = false
        ackHandlers.removeAll()
        transport?.onText = nil
        transport?.onClose = nil
        transport?.close()
        transport = nil
    }

    /// Emits an event. Dropped when not connected, like socket.io-client with
    /// buffering off. With `ack`, the server's reply is passed to it; acks still
    /// pending when the connection ends are dropped.
    @discardableResult
    func emit(_ event: String, _ payload: Any, ack: ((Any?) -> Void)? = nil) -> Bool {
        guard isConnected, let transport,
              let text = Self.encode([event, payload]) else { return false }
        if let ack {
            let id = nextAckId
            nextAckId += 1
            ackHandlers[id] = ack
            transport.send("42\(id)" + text)
        } else {
            transport.send("42" + text)
        }
        return true
    }

    // MARK: - internals

    private func open() {
        var request = URLRequest(url: url)
        request.timeoutInterval = 20
        for (k, v) in headers { request.setValue(v, forHTTPHeaderField: k) }
        let t = makeTransport(request)
        transport = t
        t.onText = { [weak self, weak t] text in
            guard let self, let t, self.transport === t else { return }
            self.handle(text)
        }
        t.onClose = { [weak self, weak t] _ in
            guard let self, let t, self.transport === t else { return }
            self.lost(.transportClose)
        }
        t.connect()
    }

    private func handle(_ text: String) {
        guard let kind = text.first else { return }
        let rest = String(text.dropFirst())
        switch kind {
        case "0": // Engine.IO open
            if let open = Self.decodeObject(rest) {
                let interval = (open["pingInterval"] as? NSNumber)?.doubleValue ?? 25000
                let timeout = (open["pingTimeout"] as? NSNumber)?.doubleValue ?? 20000
                pingDeadline = (interval + timeout) / 1000
            }
            armPingWatchdog()
            transport?.send("40" + (Self.encode(auth) ?? "{}"))
        case "2": // ping
            transport?.send("3" + rest)
            armPingWatchdog()
        case "1": // Engine.IO close
            lost(.transportClose)
        case "4":
            handleSocketIO(rest)
        default:
            break // "3" pong, "6" noop: nothing to do
        }
    }

    private func handleSocketIO(_ packet: String) {
        guard let type = packet.first else { return }
        var body = Substring(packet.dropFirst())
        // Skip a namespace ("/ns,") — the gateway uses "/", but be lenient.
        if body.first == "/", let comma = body.firstIndex(of: ",") {
            body = body[body.index(after: comma)...]
        }
        // An ack id, if any.
        let digits = body.prefix(while: { $0.isNumber })
        let ackId = Int(digits)
        body = body.dropFirst(digits.count)

        switch type {
        case "0": // CONNECT
            isConnected = true
            attempts = 0
            onConnect?()
        case "1": // DISCONNECT from the server: final.
            isConnected = false
            ackHandlers.removeAll()
            stopped = true
            pingWatchdog?.cancel()
            transport?.onText = nil
            transport?.onClose = nil
            transport?.close()
            transport = nil
            onDisconnect?(.serverDisconnect)
        case "2": // EVENT
            guard let array = Self.decodeArray(String(body)),
                  let name = array.first as? String else { return }
            onEvent?(name, array.count > 1 ? array[1] : nil)
        case "4": // CONNECT_ERROR (middleware refused). socket.io-client does not retry these.
            let message = (Self.decodeObject(String(body))?["message"] as? String) ?? String(body)
            stopped = true
            pingWatchdog?.cancel()
            transport?.onText = nil
            transport?.onClose = nil
            transport?.close()
            transport = nil
            onConnectError?(message)
        case "3": // ACK for one of our emits
            guard let ackId, let handler = ackHandlers.removeValue(forKey: ackId) else { return }
            let array = Self.decodeArray(String(body)) ?? []
            handler(array.first)
        default:
            break
        }
    }

    private func armPingWatchdog() {
        pingWatchdog?.cancel()
        let deadline = pingDeadline
        pingWatchdog = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(deadline * 1_000_000_000))
            guard !Task.isCancelled else { return }
            self?.lost(.pingTimeout)
        }
    }

    private func lost(_ reason: DisconnectReason) {
        guard !stopped else { return }
        let wasConnected = isConnected
        isConnected = false
        ackHandlers.removeAll()
        pingWatchdog?.cancel()
        transport?.onText = nil
        transport?.onClose = nil
        transport?.close()
        transport = nil
        if wasConnected { onDisconnect?(reason) }
        scheduleReconnect()
    }

    private func scheduleReconnect() {
        reconnectTask?.cancel()
        let delay = reconnectDelay(attempts)
        attempts += 1
        reconnectTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(max(0, delay) * 1_000_000_000))
            guard let self, !Task.isCancelled, !self.stopped else { return }
            await self.beforeReconnect?()
            guard !Task.isCancelled, !self.stopped else { return }
            self.open()
        }
    }

    // MARK: - JSON

    static func encode(_ value: Any) -> String? {
        guard JSONSerialization.isValidJSONObject(value),
              let data = try? JSONSerialization.data(withJSONObject: value) else { return nil }
        return String(data: data, encoding: .utf8)
    }

    static func decodeObject(_ text: String) -> [String: Any]? {
        guard let data = text.data(using: .utf8) else { return nil }
        return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    }

    static func decodeArray(_ text: String) -> [Any]? {
        guard let data = text.data(using: .utf8) else { return nil }
        return (try? JSONSerialization.jsonObject(with: data)) as? [Any]
    }
}

/// Splits the gateway URL the server returns into a WebSocket URL for Engine.IO.
/// Absolute (`https://host/path`, `wss://…`) or a path (`/api/v1/inapp/register`)
/// resolved against `apiBaseURL`. Anything else falls back to the default path.
func socketURL(wsUrl: String, apiBaseURL: URL) -> URL? {
    let defaultPath = "/api/v1/inapp/register"
    let raw = wsUrl.trimmingCharacters(in: .whitespacesAndNewlines)
    var components: URLComponents?
    if let parsed = URLComponents(string: raw), parsed.scheme != nil, parsed.host != nil {
        components = parsed
    } else {
        components = URLComponents(url: apiBaseURL, resolvingAgainstBaseURL: false)
        let path = raw.hasPrefix("/") && !raw.hasPrefix("//")
            ? String(raw.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)[0])
            : defaultPath
        components?.path = path.isEmpty ? defaultPath : path
    }
    guard var c = components else { return nil }
    switch c.scheme?.lowercased() {
    case "https", "wss": c.scheme = "wss"
    default: c.scheme = "ws"
    }
    if c.path.isEmpty || c.path == "/" { c.path = defaultPath }
    if !c.path.hasSuffix("/") { c.path += "/" }
    c.fragment = nil
    c.queryItems = [
        URLQueryItem(name: "EIO", value: "4"),
        URLQueryItem(name: "transport", value: "websocket"),
    ]
    return c.url
}
