import Foundation
import Testing
@testable import OnchainSuite

/// A WebSocket the test drives by hand.
@MainActor
final class FakeTransport: WebSocketTransport {
    var onText: ((String) -> Void)?
    var onClose: ((Error?) -> Void)?
    let request: URLRequest
    private(set) var sent: [String] = []
    private(set) var connected = false
    private(set) var closed = false

    init(request: URLRequest) { self.request = request }

    func connect() { connected = true }
    func send(_ text: String) { sent.append(text) }
    func close() { closed = true }

    /// What the server says.
    func receive(_ text: String) { onText?(text) }
    func drop() { onClose?(URLError(.networkConnectionLost)) }

    /// Socket.IO events the client emitted, as (name, payload, ackId).
    var events: [(name: String, payload: [String: Any], ack: Int?)] {
        sent.compactMap { text in
            guard text.hasPrefix("42") else { return nil }
            var body = Substring(text.dropFirst(2))
            let digits = body.prefix(while: { $0.isNumber })
            body = body.dropFirst(digits.count)
            guard let array = SocketIOConnection.decodeArray(String(body)),
                  let name = array.first as? String else { return nil }
            return (name, (array.count > 1 ? array[1] as? [String: Any] : nil) ?? [:], Int(digits))
        }
    }

    /// Plays the server side of a successful handshake up to the REGISTER ack.
    func acceptSession() {
        receive(#"0{"sid":"e1","upgrades":[],"pingInterval":25000,"pingTimeout":20000,"maxPayload":1000000}"#)
        receive(#"40{"sid":"s1"}"#)
        if let ack = events.last(where: { $0.name == "REGISTER" })?.ack {
            receive("43\(ack)[{\"ok\":true,\"pendingCount\":0}]")
        }
    }
}

@MainActor
final class TransportRecorder {
    private(set) var transports: [FakeTransport] = []
    var last: FakeTransport? { transports.last }

    lazy var factory: TransportFactory = { [unowned self] request in
        let t = FakeTransport(request: request)
        self.transports.append(t)
        return t
    }

    /// Waits (yielding to the main actor) until `count` transports exist.
    func waitFor(_ count: Int, sourceLocation: SourceLocation = #_sourceLocation) async {
        for _ in 0..<2000 where transports.count < count {
            await Task.yield()
            try? await Task.sleep(nanoseconds: 1_000_000)
        }
        #expect(transports.count >= count, "transport never opened", sourceLocation: sourceLocation)
    }
}

/// Stubs HTTP for a URLSession built with `StubURLProtocol.session()`.
final class StubURLProtocol: URLProtocol {
    struct Recorded {
        let request: URLRequest
        let body: [String: Any]
    }

    nonisolated(unsafe) static var handler: ((URLRequest) -> (Int, [String: Any]))?
    nonisolated(unsafe) static var requests: [Recorded] = []
    private static let lock = NSLock()

    static func session() -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubURLProtocol.self]
        return URLSession(configuration: config)
    }

    static func reset() {
        lock.lock(); defer { lock.unlock() }
        handler = nil
        requests = []
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        var data = request.httpBody
        if data == nil, let stream = request.httpBodyStream {
            stream.open()
            var buffer = Data()
            let size = 4096
            let chunk = UnsafeMutablePointer<UInt8>.allocate(capacity: size)
            while stream.hasBytesAvailable {
                let n = stream.read(chunk, maxLength: size)
                if n <= 0 { break }
                buffer.append(chunk, count: n)
            }
            chunk.deallocate()
            stream.close()
            data = buffer
        }
        let body = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
        Self.lock.lock()
        Self.requests.append(Recorded(request: request, body: body))
        let handler = Self.handler
        Self.lock.unlock()

        let (status, json) = handler?(request) ?? (404, [:])
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: (try? JSONSerialization.data(withJSONObject: json)) ?? Data())
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}
