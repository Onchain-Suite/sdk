import Foundation
import Testing
@testable import OnchainSuite

@MainActor
@Suite(.serialized)
final class SocketIOTests {
    private func make(_ recorder: TransportRecorder) -> SocketIOConnection {
        SocketIOConnection(
            url: URL(string: "wss://api.example.com/api/v1/inapp/register/?EIO=4&transport=websocket")!,
            headers: ["Origin": "app://com.example.app"],
            auth: ["token": "session-token"],
            makeTransport: recorder.factory,
            reconnectDelay: { _ in 0 }
        )
    }

    @Test func testHandshakeSendsAuthAndOriginThenConnects() {
        let recorder = TransportRecorder()
        let socket = make(recorder)
        var connected = 0
        socket.onConnect = { connected += 1 }
        socket.connect()

        let t = recorder.last!
        #expect(t.request.value(forHTTPHeaderField: "Origin") == "app://com.example.app")
        t.receive(#"0{"sid":"x","pingInterval":25000,"pingTimeout":20000}"#)
        #expect(t.sent.first == #"40{"token":"session-token"}"#)
        #expect(!(socket.isConnected))

        t.receive(#"40{"sid":"s"}"#)
        #expect(socket.isConnected)
        #expect(connected == 1)
    }

    @Test func testAnswersPings() {
        let recorder = TransportRecorder()
        let socket = make(recorder)
        socket.connect()
        let t = recorder.last!
        t.receive(#"0{"sid":"x"}"#)
        t.receive("2")
        #expect(t.sent.last == "3")
    }

    @Test func testEventsAndAcks() {
        let recorder = TransportRecorder()
        let socket = make(recorder)
        var got: [(String, Any?)] = []
        socket.onEvent = { got.append(($0, $1)) }
        socket.connect()
        let t = recorder.last!
        t.receive(#"0{"sid":"x"}"#)
        t.receive(#"40{"sid":"s"}"#)

        t.receive(#"42["PUSH",{"deliveryId":"d1"}]"#)
        #expect(got.first?.0 == "PUSH")
        #expect((got.first?.1 as? [String: Any])?["deliveryId"] as? String == "d1")

        var reply: Any?
        #expect(socket.emit("REGISTER", ["a": 1]) { reply = $0 })
        #expect(t.sent.last == #"420["REGISTER",{"a":1}]"#)
        t.receive(#"430[{"ok":true}]"#)
        #expect((reply as? [String: Any])?["ok"] as? Bool == true)

        #expect(socket.emit("EVENT", ["type": "viewed"]))
        #expect(t.sent.last == #"42["EVENT",{"type":"viewed"}]"#)
    }

    @Test func testEmitIsDroppedWhenNotConnected() {
        let socket = make(TransportRecorder())
        #expect(!(socket.emit("EVENT", ["x": 1])))
    }

    @Test func testServerDisconnectIsFinal() async {
        let recorder = TransportRecorder()
        let socket = make(recorder)
        var reasons: [DisconnectReason] = []
        socket.onDisconnect = { reasons.append($0) }
        socket.connect()
        let t = recorder.last!
        t.receive(#"0{"sid":"x"}"#)
        t.receive(#"40{"sid":"s"}"#)
        t.receive("41")

        #expect(reasons == [.serverDisconnect])
        #expect(!(socket.isConnected))
        #expect(t.closed)
        try? await Task.sleep(nanoseconds: 50_000_000)
        #expect(recorder.transports.count == 1, "must not reconnect after a server disconnect")
    }

    @Test func testDroppedSocketReconnects() async {
        let recorder = TransportRecorder()
        let socket = make(recorder)
        var reasons: [DisconnectReason] = []
        var connects = 0
        socket.onDisconnect = { reasons.append($0) }
        socket.onConnect = { connects += 1 }
        socket.connect()
        let first = recorder.last!
        first.receive(#"0{"sid":"x"}"#)
        first.receive(#"40{"sid":"s"}"#)
        first.drop()
        #expect(reasons == [.transportClose])

        await recorder.waitFor(2)
        let second = recorder.last!
        #expect(!(first === second))
        second.receive(#"0{"sid":"y"}"#)
        #expect(second.sent.first == #"40{"token":"session-token"}"#)
        second.receive(#"40{"sid":"s2"}"#)
        #expect(connects == 2)
        socket.disconnect()
    }

    @Test func testPingTimeoutReconnects() async {
        let recorder = TransportRecorder()
        let socket = make(recorder)
        socket.connect()
        let t = recorder.last!
        // 10 ms interval + 10 ms timeout, then silence.
        t.receive(#"0{"sid":"x","pingInterval":10,"pingTimeout":10}"#)
        t.receive(#"40{"sid":"s"}"#)
        await recorder.waitFor(2)
        #expect(t.closed)
        socket.disconnect()
    }

    @Test func testConnectErrorIsReportedAndNotRetried() async {
        let recorder = TransportRecorder()
        let socket = make(recorder)
        var errors: [String] = []
        socket.onConnectError = { errors.append($0) }
        socket.connect()
        let t = recorder.last!
        t.receive(#"0{"sid":"x"}"#)
        t.receive(#"44{"message":"Unauthorized"}"#)
        #expect(errors == ["Unauthorized"])
        try? await Task.sleep(nanoseconds: 50_000_000)
        #expect(recorder.transports.count == 1)
    }

    @Test func testClientDisconnectSendsCloseAndStops() async {
        let recorder = TransportRecorder()
        let socket = make(recorder)
        var reasons: [DisconnectReason] = []
        socket.onDisconnect = { reasons.append($0) }
        socket.connect()
        let t = recorder.last!
        t.receive(#"0{"sid":"x"}"#)
        t.receive(#"40{"sid":"s"}"#)
        socket.disconnect()
        #expect(t.sent.last == "41")
        #expect(t.closed)
        #expect(reasons == [])
        try? await Task.sleep(nanoseconds: 50_000_000)
        #expect(recorder.transports.count == 1)
    }

    @Test func testSocketURL() {
        let base = URL(string: "https://api.example.com")!
        #expect(socketURL(wsUrl: "https://gw.example.com/api/v1/inapp/register", apiBaseURL: base)?.absoluteString == "wss://gw.example.com/api/v1/inapp/register/?EIO=4&transport=websocket")
        #expect(socketURL(wsUrl: "/api/v1/inapp/register?x=1", apiBaseURL: base)?.absoluteString == "wss://api.example.com/api/v1/inapp/register/?EIO=4&transport=websocket")
        #expect(socketURL(wsUrl: "", apiBaseURL: URL(string: "http://localhost:3000")!)?.absoluteString == "ws://localhost:3000/api/v1/inapp/register/?EIO=4&transport=websocket")
        #expect(socketURL(wsUrl: "wss://gw.example.com", apiBaseURL: base)?.absoluteString == "wss://gw.example.com/api/v1/inapp/register/?EIO=4&transport=websocket")
    }
}
