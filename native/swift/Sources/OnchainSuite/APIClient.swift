import Foundation

/// HTTP calls to the in-app API. Every request carries `Origin: app://<appId>`,
/// which the API checks against the workspace's allowed app IDs.
@MainActor
struct APIClient {
    let baseURL: URL
    let publishableKey: String
    let origin: String
    let session: URLSession
    let userAgent: String

    struct SessionGrant {
        let token: String
        let wsUrl: String
        /// Seconds the token lasts. Only from servers that support renewing.
        let expiresIn: TimeInterval?
        let renewalToken: String?
    }

    /// A publishable-key call (sign-in and session renewal).
    func publicPost(_ path: String, _ body: [String: Any]) async throws -> [String: Any] {
        try await send(path, method: "POST", body: body, headers: ["x-publishable-key": publishableKey])
    }

    /// A call made with the session token the socket also uses.
    func sessionCall(_ path: String, method: String, token: String, _ body: [String: Any]) async throws {
        _ = try await send(path, method: method, body: body, headers: ["Authorization": "Bearer \(token)"])
    }

    func grant(from data: [String: Any]) throws -> SessionGrant {
        guard let token = data["token"] as? String, !token.isEmpty else {
            throw OnchainSuiteError(status: 0, code: "BAD_RESPONSE", message: "The API returned no session token")
        }
        return SessionGrant(
            token: token,
            wsUrl: (data["wsUrl"] as? String) ?? "",
            expiresIn: (data["expiresIn"] as? NSNumber)?.doubleValue,
            renewalToken: (data["renewalToken"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        )
    }

    private func send(
        _ path: String,
        method: String,
        body: [String: Any],
        headers: [String: String]
    ) async throws -> [String: Any] {
        var request = URLRequest(url: url(for: path))
        request.httpMethod = method
        request.timeoutInterval = 30
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue(origin, forHTTPHeaderField: "Origin")
        request.setValue(userAgent, forHTTPHeaderField: "User-Agent")
        for (k, v) in headers { request.setValue(v, forHTTPHeaderField: k) }
        request.httpBody = try JSONSerialization.data(withJSONObject: body)

        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request)
        } catch let error as URLError where error.code == .timedOut {
            throw OnchainSuiteError(status: 0, code: "TIMEOUT", message: "\(method) \(path) timed out")
        } catch {
            throw OnchainSuiteError(status: 0, code: "NETWORK_ERROR", message: error.localizedDescription)
        }
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        guard (200..<300).contains(status) else {
            throw Self.error(status: status, body: json)
        }
        if let inner = json["data"] as? [String: Any] { return inner }
        return json
    }

    func url(for path: String) -> URL {
        var base = baseURL.absoluteString
        while base.hasSuffix("/") { base.removeLast() }
        return URL(string: base + path)!
    }

    /// Same mapping as the server SDKs: the API's code and message when present.
    nonisolated static func error(status: Int, body: [String: Any]) -> OnchainSuiteError {
        let err = body["error"] as? [String: Any]
        let fallback: String
        switch status {
        case 401: fallback = "UNAUTHORIZED"
        case 403: fallback = "FORBIDDEN"
        case 404: fallback = "NOT_FOUND"
        case 429: fallback = "RATE_LIMITED"
        case 500...599: fallback = "INTERNAL_ERROR"
        default: fallback = "HTTP_ERROR"
        }
        let code = (err?["code"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? fallback
        func text(_ v: Any?) -> String? {
            if let s = v as? String, !s.isEmpty { return s }
            if let a = v as? [Any] { return a.map { "\($0)" }.joined(separator: "; ") }
            return nil
        }
        let message = text(err?["message"]) ?? text(body["message"]) ?? "Request failed with status \(status)"
        return OnchainSuiteError(status: status, code: code, message: message)
    }
}
