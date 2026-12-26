import Foundation
import Testing
@testable import OnchainSuite

@MainActor
@Suite(.serialized)
final class InAppClientTests {
    private var recorder: TransportRecorder!
    private var clock = Date(timeIntervalSince1970: 1_800_000_000)

    init() {
        StubURLProtocol.reset()
        recorder = TransportRecorder()
        StubURLProtocol.handler = { request in
            switch request.url?.path {
            case "/api/v1/inapp/identify", "/api/v1/inapp/verify":
                return (201, ["success": true, "data": ["token": "sess", "wsUrl": "/api/v1/inapp/register"]])
            case "/api/v1/inapp/challenge":
                return (201, ["success": true, "data": ["message": "Sign this\nDomain: com.example.app"]])
            case "/api/v1/inapp/push/device", "/api/v1/inapp/push":
                return (200, ["success": true, "data": ["ok": true]])
            default:
                return (404, [:])
            }
        }
    }

    private func makeClient(
        signMessage: ((String, String) async throws -> String)? = nil,
        connectTimeout: TimeInterval = 2
    ) -> OnchainSuiteInApp {
        OnchainSuiteInApp(
            configuration: .init(
                publishableKey: "pk_live_abc",
                apiBaseURL: URL(string: "https://api.example.com/")!,
                appId: "com.example.app",
                signMessage: signMessage,
                urlSession: StubURLProtocol.session(),
                connectTimeout: connectTimeout
            ),
            makeTransport: recorder.factory,
            now: { [unowned self] in self.clock }
        )
    }

    /// identify() with the server accepting the session.
    private func signedIn() async throws -> OnchainSuiteInApp {
        let client = makeClient()
        async let done: Void = client.identify(userId: "user_1", userToken: "jwt")
        await recorder.waitFor(1)
        recorder.last!.acceptSession()
        try await done
        return client
    }

    private func push(_ json: String) {
        recorder.last!.receive(#"42["PUSH","# + json + "]")
    }

    private func message(_ id: String, expiresIn: TimeInterval? = 3600, cta: Bool = true) -> String {
        var fields = [#""deliveryId":"\#(id)""#, #""campaignRunId":"run_1""#, #""title":"Hi""#, #""body":"There""#]
        if cta { fields.append(#""cta":{"label":"Open","url":"https://example.com/x"}"#) }
        if let expiresIn {
            let f = ISO8601DateFormatter()
            f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            fields.append(#""expiresAt":"\#(f.string(from: clock.addingTimeInterval(expiresIn)))""#)
        }
        return "{" + fields.joined(separator: ",") + "}"
    }

    @Test func testIdentifySendsKeyAndOriginAndConnects() async throws {
        let client = try await signedIn()
        #expect(client.status == .connected)
        #expect(client.identity == .user(userId: "user_1"))

        let call = try #require(StubURLProtocol.requests.first)
        #expect(call.request.url?.absoluteString == "https://api.example.com/api/v1/inapp/identify")
        #expect(call.request.value(forHTTPHeaderField: "x-publishable-key") == "pk_live_abc")
        #expect(call.request.value(forHTTPHeaderField: "Origin") == "app://com.example.app")
        #expect(call.body["userId"] as? String == "user_1")
        #expect(call.body["userToken"] as? String == "jwt")
        #expect(call.body["renewable"] as? Bool == true)

        let socket = recorder.last!
        #expect(socket.request.url?.absoluteString == "wss://api.example.com/api/v1/inapp/register/?EIO=4&transport=websocket")
        #expect(socket.request.value(forHTTPHeaderField: "Origin") == "app://com.example.app")
        #expect(socket.sent.contains(#"40{"token":"sess"}"#))
        let register = try #require(socket.events.first { $0.name == "REGISTER" })
        #expect(register.payload["walletAddress"] == nil, "a web2 user sends no wallet")
    }

    // MARK: - session renewal

    /// Answers like a server that can renew: tokens t1, t2, … with r1, r2, …
    private func renewableServer(renewStatus: @escaping () -> Int = { 201 }) {
        let base = StubURLProtocol.handler!
        nonisolated(unsafe) var n = 0
        StubURLProtocol.handler = { request in
            switch request.url?.path {
            case "/api/v1/inapp/session/end":
                return (201, ["success": true, "data": ["ended": true]])
            case "/api/v1/inapp/session/renew" where renewStatus() != 201:
                return (renewStatus(), ["success": false, "error": ["code": "X", "message": "no"]])
            case "/api/v1/inapp/identify", "/api/v1/inapp/session/renew":
                n += 1
                return (201, ["success": true, "data": [
                    "token": "t\(n)", "wsUrl": "/api/v1/inapp/register", "expiresIn": 3600, "renewalToken": "r\(n)",
                ]])
            default:
                return base(request)
            }
        }
    }

    private func calls(_ path: String) -> [StubURLProtocol.Recorded] {
        StubURLProtocol.requests.filter { $0.request.url?.path == "/api/v1/inapp" + path }
    }

    private func eventually(_ what: Comment, _ check: () -> Bool) async {
        for _ in 0..<2000 where !check() { try? await Task.sleep(nanoseconds: 1_000_000) }
        #expect(check(), what)
    }

    @Test func testRenewsADueTokenForThePushCallAndTheOpenConnection() async throws {
        renewableServer()
        let client = try await signedIn()
        clock = clock.addingTimeInterval(3000)
        async let a: Void = client.registerDevice(token: "a1")
        async let b: Void = client.registerDevice(token: "b2")
        _ = try await (a, b)
        #expect(calls("/session/renew").count == 1, "each renewal token works once")
        #expect(calls("/session/renew").first?.body["renewalToken"] as? String == "r1")
        #expect(calls("/push/device").allSatisfy {
            $0.request.value(forHTTPHeaderField: "Authorization") == "Bearer t2"
        })
        #expect(recorder.transports.count == 1)
        #expect(recorder.last!.events.contains { $0.name == "RENEW" && $0.payload["token"] as? String == "t2" })
        #expect(client.status == .connected)
    }

    @Test func testComesBackAfterSleepingPastTheTokensEnd() async throws {
        renewableServer()
        let client = try await signedIn()
        clock = clock.addingTimeInterval(18_000)
        recorder.last!.receive("41")
        #expect(client.status == .disconnected)
        #expect(client.lastError == nil)
        await recorder.waitFor(2)
        recorder.last!.acceptSession()
        #expect(recorder.last!.sent.contains(#"40{"token":"t2"}"#))
        #expect(client.status == .connected)
        #expect(client.identity == .user(userId: "user_1"))
    }

    @Test func testSignsOutWhenTheSessionCannotBeRenewed() async throws {
        renewableServer(renewStatus: { 401 })
        let client = try await signedIn()
        var ended = 0
        client.onSessionEnded = { ended += 1 }
        clock = clock.addingTimeInterval(18_000)
        recorder.last!.receive("41")
        await eventually("session ended") { ended == 1 }
        #expect(client.identity == nil)
        #expect(client.status == .idle)
        #expect((client.lastError as? OnchainSuiteError)?.code == "SESSION_ENDED")
        await #expect(throws: OnchainSuiteError.self) { try await client.registerDevice(token: "a1") }
    }

    @Test func testDoesNotFightAServerThatRefusesANewSession() async throws {
        renewableServer()
        let client = try await signedIn()
        recorder.last!.receive("41")
        try await Task.sleep(nanoseconds: 50_000_000)
        #expect(calls("/session/renew").isEmpty)
        #expect(client.lastError != nil)
    }

    @Test func testChecksInWhenTheServerEndsTheSessionElsewhere() async throws {
        renewableServer(renewStatus: { 401 })
        let client = try await signedIn()
        clock = clock.addingTimeInterval(600)
        recorder.last!.receive("41")
        await eventually("session ended") { client.identity == nil }
        #expect(client.status == .idle)
    }

    @Test func testABusyServerDoesNotSignTheUserOut() async throws {
        renewableServer(renewStatus: { 503 })
        let client = try await signedIn()
        var ended = 0
        client.onSessionEnded = { ended += 1 }
        clock = clock.addingTimeInterval(3000)
        try await client.registerDevice(token: "a1")
        #expect(calls("/push/device").first?.request.value(forHTTPHeaderField: "Authorization") == "Bearer t1")
        #expect(ended == 0)
        #expect(client.identity == .user(userId: "user_1"))
    }

    @Test func testLogoutEndsTheSessionOnTheServer() async throws {
        renewableServer()
        let client = try await signedIn()
        await client.reset()
        await eventually("session end call") { self.calls("/session/end").count == 1 }
        #expect(calls("/session/end").first?.body["renewalToken"] as? String == "r1")
    }

    @Test func testAServerThatCannotRenewWorksAsBefore() async throws {
        let client = try await signedIn()
        clock = clock.addingTimeInterval(86_400)
        try await client.registerDevice(token: "a1")
        await client.reset()
        try await Task.sleep(nanoseconds: 50_000_000)
        #expect(calls("/session/renew").isEmpty)
        #expect(calls("/session/end").isEmpty)
    }

    @Test func testIdentifyRequiresAToken() async {
        let client = makeClient()
        do {
            try await client.identify(userId: "u", userToken: " ")
            Issue.record("expected an error")
        } catch let error as OnchainSuiteError {
            #expect(error.code == "INVALID_ARGUMENT")
        } catch { Issue.record("\(error)") }
        #expect(StubURLProtocol.requests.isEmpty)
    }

    @Test func testApiErrorFailsSignIn() async {
        StubURLProtocol.handler = { _ in
            (401, ["success": false, "error": ["code": "UNAUTHORIZED", "message": "Invalid user token"]])
        }
        let client = makeClient()
        do {
            try await client.identify(userId: "u", userToken: "bad")
            Issue.record("expected an error")
        } catch let error as OnchainSuiteError {
            #expect(error.status == 401)
            #expect(error.code == "UNAUTHORIZED")
            #expect(error.message == "Invalid user token")
        } catch { Issue.record("\(error)") }
        #expect(client.status == .error)
        #expect(client.identity == nil)
    }

    @Test func testRejectedAppIdFailsSignIn() async {
        let client = makeClient()
        async let done: Void = client.identify(userId: "u", userToken: "jwt")
        await recorder.waitFor(1)
        let t = recorder.last!
        t.receive(#"0{"sid":"x"}"#)
        t.receive(#"40{"sid":"s"}"#) // accepted at first…
        t.receive("41")              // …then closed: origin not allowed
        do {
            try await done
            Issue.record("expected an error")
        } catch let error as OnchainSuiteError {
            #expect(error.code == "SERVER_DISCONNECT")
            #expect(error.message.contains("app://com.example.app"))
        } catch { Issue.record("\(error)") }
        #expect(client.status == .error)
    }

    @Test func testWalletSignIn() async throws {
        var signed: (String, String)?
        let client = makeClient(signMessage: { message, wallet in
            signed = (message, wallet)
            return "0xsig"
        })
        async let done: Void = client.start(walletAddress: "0xAbC")
        await recorder.waitFor(1)
        recorder.last!.acceptSession()
        try await done

        #expect(signed?.1 == "0xAbC")
        #expect(signed?.0 == "Sign this\nDomain: com.example.app")
        let verify = try #require(StubURLProtocol.requests.first { $0.request.url?.path == "/api/v1/inapp/verify" })
        #expect(verify.body["signature"] as? String == "0xsig")
        #expect(client.identity == .wallet(address: "0xAbC"))
        let register = try #require(recorder.last!.events.first { $0.name == "REGISTER" })
        #expect(register.payload["walletAddress"] as? String == "0xAbC")
    }

    @Test func testWalletNeedsASigner() async {
        let client = makeClient()
        do {
            try await client.start(walletAddress: "0xabc")
            Issue.record("expected an error")
        } catch let error as OnchainSuiteError {
            #expect(error.code == "INVALID_ARGUMENT")
        } catch { Issue.record("\(error)") }
    }

    @Test func testReceivesMessagesAndReportsDeliveredOnce() async throws {
        let client = try await signedIn()
        var callbacks = 0
        client.onMessage = { _ in callbacks += 1 }
        push(message("d1"))
        push(message("d1")) // replay
        #expect(client.messages.map(\.deliveryId) == ["d1"])
        #expect(client.messages.first?.cta?.url.absoluteString == "https://example.com/x")
        #expect(client.messages.first?.expiresAt != nil)
        #expect(callbacks == 1)

        let delivered = recorder.last!.events.filter { $0.name == "EVENT" && $0.payload["type"] as? String == "delivered" }
        #expect(delivered.count == 1)
        #expect(delivered.first?.payload["deliveryId"] as? String == "d1")
        #expect(delivered.first?.payload["campaignRunId"] as? String == "run_1")
        #expect(delivered.first?.payload["walletAddress"] == nil)
    }

    @Test func testLinkCheckKeepsDeepLinksAndRefusesScriptSchemes() {
        for ok in ["https://x.io/a", "http://localhost:3000", "/rewards", "rewards?u=javascript:1", "myapp://offer/1", "mailto:a@b.co", "wc:abc"] {
            #expect(isSafeLinkURL(ok), "\(ok)")
        }
        for bad in ["javascript:x", " JaVaScRiPt:x", "java\tscript:x", "java\nscript:x", "java\r\nscript:x", "\u{1}javascript:x", "javascript\u{200b}:x", "data:text/html,x", "VBScript:x", "file:///x", "blob:https://x.io/1"] {
            #expect(!isSafeLinkURL(bad), "\(bad)")
        }
    }

    @Test func testUnsafeLinkDropsTheButtonAndKeepsTheMessage() async throws {
        let client = try await signedIn()
        push(message("d1").replacingOccurrences(of: "https://example.com/x", with: "JavaScript:void(0)"))
        push(message("d2").replacingOccurrences(of: "https://example.com/x", with: "myapp://offer/1"))
        #expect(client.messages.map(\.deliveryId) == ["d1", "d2"])
        #expect(client.messages.first?.cta == nil)
        #expect(client.click("d1") == nil)
        #expect(client.click("d2")?.absoluteString == "myapp://offer/1")
    }

    @Test func testViewedOnceDismissAndClick() async throws {
        let client = try await signedIn()
        push(message("d1"))
        push(message("d2", cta: false))

        client.markViewed("d1")
        client.markViewed("d1")
        #expect(client.click("d1")?.absoluteString == "https://example.com/x")
        #expect(client.click("d2") == nil)
        client.dismiss("d2")
        #expect(client.messages.map(\.deliveryId) == ["d1"])

        let types = recorder.last!.events.filter { $0.name == "EVENT" }.map {
            "\($0.payload["deliveryId"]!):\($0.payload["type"]!)"
        }
        #expect(types == ["d1:delivered", "d2:delivered", "d1:viewed", "d1:clicked", "d2:clicked", "d2:dismissed"])

        // A replay of a dismissed message stays gone.
        push(message("d2"))
        #expect(client.messages.map(\.deliveryId) == ["d1"])
    }

    @Test func testExpiredMessagesAreDroppedAndPruned() async throws {
        let client = try await signedIn()
        push(message("old", expiresIn: -1))
        #expect(client.messages.isEmpty)
        push(message("soon", expiresIn: 60))
        push(message("never", expiresIn: nil))
        #expect(client.messages.count == 2)
        clock = clock.addingTimeInterval(120)
        client.pruneExpired()
        #expect(client.messages.map(\.deliveryId) == ["never"])
    }

    @Test func testMaxMessagesKeepsNewest() async throws {
        let client = OnchainSuiteInApp(
            configuration: .init(
                publishableKey: "pk_live_abc", apiBaseURL: URL(string: "https://api.example.com")!,
                appId: "com.example.app", maxMessages: 2, urlSession: StubURLProtocol.session()
            ),
            makeTransport: recorder.factory, now: { [unowned self] in self.clock }
        )
        async let done: Void = client.identify(userId: "u", userToken: "jwt")
        await recorder.waitFor(1)
        recorder.last!.acceptSession()
        try await done
        for id in ["a", "b", "c"] { push(message(id)) }
        #expect(client.messages.map(\.deliveryId) == ["b", "c"])
    }

    @Test func testDisconnectAndReconnectUpdateStatus() async throws {
        let client = try await signedIn()
        recorder.last!.drop()
        #expect(client.status == .disconnected)
        await recorder.waitFor(2)
        recorder.last!.acceptSession()
        #expect(client.status == .connected)
        await client.reset()
    }

    @Test func testResetClosesAndClears() async throws {
        let client = try await signedIn()
        push(message("d1"))
        let socket = recorder.last!
        await client.reset()
        #expect(client.status == .idle)
        #expect(client.identity == nil)
        #expect(client.messages.isEmpty)
        #expect(socket.closed)
        #expect(socket.sent.last == "41")
    }

    @Test func testRegisterAndUnregisterDevice() async throws {
        let client = makeClient()
        do {
            try await client.registerDevice(token: "abc")
            Issue.record("expected an error before sign-in")
        } catch {}

        let signed = try await signedIn()
        try await signed.registerDevice(token: Data([0x0a, 0xff, 0x01]))
        let register = try #require(StubURLProtocol.requests.last)
        #expect(register.request.url?.path == "/api/v1/inapp/push/device")
        #expect(register.request.httpMethod == "POST")
        #expect(register.request.value(forHTTPHeaderField: "Authorization") == "Bearer sess")
        #expect(register.request.value(forHTTPHeaderField: "x-publishable-key") == nil)
        #expect(register.body["token"] as? String == "0aff01")
        #expect(register.body["platform"] as? String == "ios")
        #expect(register.body["appId"] as? String == "com.example.app")

        try await signed.unregisterDevice(token: "0aff01")
        let unregister = try #require(StubURLProtocol.requests.last)
        #expect(unregister.request.url?.path == "/api/v1/inapp/push")
        #expect(unregister.request.httpMethod == "DELETE")
        #expect(unregister.body["token"] as? String == "0aff01")
    }

    @Test func testANewSignInReplacesTheOldSession() async throws {
        let client = try await signedIn()
        let first = recorder.last!
        async let done: Void = client.identify(userId: "user_2", userToken: "jwt2")
        await recorder.waitFor(2)
        #expect(first.closed)
        recorder.last!.acceptSession()
        try await done
        #expect(client.identity == .user(userId: "user_2"))
        // Events on the old socket are ignored.
        first.receive(#"42["PUSH",{"deliveryId":"stale"}]"#)
        #expect(client.messages.isEmpty)
    }

    @Test func testErrorMapping() {
        #expect(APIClient.error(status: 429, body: [:]).code == "RATE_LIMITED")
        #expect(APIClient.error(status: 503, body: [:]).code == "INTERNAL_ERROR")
        #expect(APIClient.error(status: 400, body: ["message": ["a", "b"]]).message == "a; b")
        #expect(APIClient.error(status: 418, body: [:]).message == "Request failed with status 418")
    }
}
