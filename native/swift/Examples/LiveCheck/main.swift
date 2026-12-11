// Live check against a real API (staging). Prints PASS/FAIL per step and exits
// 1 on any failure. Never prints a key.
//
//   ONCHAINSUITE_PUBLISHABLE_KEY=pk_live_...      the workspace's publishable key
//   ONCHAINSUITE_API_BASE_URL=https://...         the API host, without /api/v1
//   ONCHAINSUITE_APP_ID=com.example.app           allowed as app://<id> for the key's environment
//   ONCHAINSUITE_WALLET=0x...                     a throwaway wallet
//   ONCHAINSUITE_SIGNER=/path/to/signer           prints the wallet's signature of stdin
//   ONCHAINSUITE_API_KEY=sk_live_...              optional: sends a real message to the wallet
//
//   swift run onchainsuite-live-check

import Foundation
import OnchainSuite

let env = ProcessInfo.processInfo.environment
func need(_ name: String) -> String {
    guard let v = env[name], !v.isEmpty else {
        FileHandle.standardError.write("Set \(name)\n".data(using: .utf8)!)
        exit(1)
    }
    return v
}

let publishableKey = need("ONCHAINSUITE_PUBLISHABLE_KEY")
let baseURL = URL(string: need("ONCHAINSUITE_API_BASE_URL"))!
let appId = need("ONCHAINSUITE_APP_ID")
let wallet = need("ONCHAINSUITE_WALLET")
let signer = need("ONCHAINSUITE_SIGNER")
let secretKey = env["ONCHAINSUITE_API_KEY"].flatMap { $0.isEmpty ? nil : $0 }
let secrets = [publishableKey, secretKey].compactMap { $0 }

/// Runs the external signer with the message on stdin.
func sign(_ message: String, _ address: String) async throws -> String {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: signer)
    let input = Pipe(), output = Pipe()
    process.standardInput = input
    process.standardOutput = output
    try process.run()
    input.fileHandleForWriting.write(message.data(using: .utf8)!)
    try input.fileHandleForWriting.close()
    process.waitUntilExit()
    let data = output.fileHandleForReading.readDataToEndOfFile()
    return String(data: data, encoding: .utf8)!.trimmingCharacters(in: .whitespacesAndNewlines)
}

@MainActor
final class Check {
    var failed = false

    func step(_ name: String, _ body: () async throws -> String) async {
        do {
            let detail = try await body()
            print("PASS  \(name)" + (detail.isEmpty ? "" : "  (\(detail))"))
        } catch {
            failed = true
            var text = "\(error)"
            if let e = error as? OnchainSuiteError { text = "\(e.code) \(e.status): \(e.message)" }
            for s in secrets { text = text.replacingOccurrences(of: s, with: "[redacted]") }
            print("FAIL  \(name)  (\(text))")
        }
    }

    func expect(_ ok: Bool, _ what: String) throws {
        if !ok { throw NSError(domain: "check", code: 1, userInfo: [NSLocalizedDescriptionKey: what]) }
    }

    func client(appId: String) -> OnchainSuiteInApp {
        OnchainSuiteInApp(configuration: .init(
            publishableKey: publishableKey, apiBaseURL: baseURL, appId: appId,
            signMessage: { try await sign($0, $1) }
        ))
    }

    func waitFor(_ seconds: Double, _ condition: () -> Bool) async -> Bool {
        let end = Date().addingTimeInterval(seconds)
        while Date() < end {
            if condition() { return true }
            try? await Task.sleep(nanoseconds: 100_000_000)
        }
        return condition()
    }

    func sendMessage(title: String) async throws {
        var request = URLRequest(url: baseURL.appendingPathComponent("api/v1/inapp/push"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(secretKey!)", forHTTPHeaderField: "Authorization")
        request.httpBody = try JSONSerialization.data(withJSONObject: [
            "walletAddress": wallet, "title": title, "body": "Sent by the Swift live check",
            "ctaLabel": "Open", "ctaUrl": "https://onchainsuite.com/?swift-live-check",
        ])
        let (data, response) = try await URLSession.shared.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            throw NSError(domain: "push", code: status, userInfo: [
                NSLocalizedDescriptionKey: "push returned \(status): \(String(data: data, encoding: .utf8) ?? "")",
            ])
        }
    }

    func run() async -> Bool {
        await step("unregistered app ID is refused") {
            let other = client(appId: "com.onchainsuite.notallowed")
            do {
                try await other.start(walletAddress: wallet)
            } catch let e as OnchainSuiteError {
                return "\(e.code) \(e.status)"
            }
            throw NSError(domain: "check", code: 1, userInfo: [NSLocalizedDescriptionKey: "signed in anyway"])
        }

        // The challenge endpoint allows 3 per 10 s per wallet.
        try? await Task.sleep(nanoseconds: 11_000_000_000)

        let inApp = client(appId: appId)
        await step("wallet sign-in with the allowed app ID connects") {
            try await inApp.start(walletAddress: wallet)
            try expect(inApp.status == .connected, "status is \(inApp.status)")
            return ""
        }
        guard inApp.status == .connected else { return false }

        if secretKey != nil {
            let title = "Swift live check \(Int(Date().timeIntervalSince1970))"
            await step("message sent to the wallet arrives") {
                try await sendMessage(title: title)
                let arrived = await waitFor(20) { inApp.messages.contains { $0.title == title } }
                try expect(arrived, "no message within 20 s")
                return ""
            }
            if let m = inApp.messages.first(where: { $0.title == title }) {
                await step("view, click and dismiss") {
                    inApp.markViewed(m.deliveryId)
                    let url = inApp.click(m.deliveryId)
                    try expect(url?.absoluteString == "https://onchainsuite.com/?swift-live-check", "cta url \(String(describing: url))")
                    inApp.dismiss(m.deliveryId)
                    try expect(!inApp.messages.contains { $0.deliveryId == m.deliveryId }, "still listed")
                    try await Task.sleep(nanoseconds: 1_000_000_000)
                    try expect(inApp.status == .connected, "connection dropped after reporting")
                    return ""
                }
            }
        } else {
            print("SKIP  message delivery (set ONCHAINSUITE_API_KEY)")
        }

        let fakeToken = Data((0..<32).map { _ in UInt8.random(in: 0...255) })
        await step("register and unregister an APNs token") {
            try await inApp.registerDevice(token: fakeToken)
            try await inApp.unregisterDevice(token: fakeToken)
            return ""
        }

        await step("reset closes the session") {
            await inApp.reset()
            try expect(inApp.status == .idle && inApp.identity == nil, "status \(inApp.status)")
            return ""
        }
        return !failed
    }
}

let ok = await Check().run()
exit(ok ? 0 : 1)
