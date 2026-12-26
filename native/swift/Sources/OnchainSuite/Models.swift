import Foundation

/// An in-app message as the gateway delivers it.
///
/// Presentation fields are optional and may grow: render what you recognise and
/// ignore the rest. A message that looks slightly off beats one that never shows.
public struct InAppMessage: Identifiable, Equatable, Sendable {
    public struct CallToAction: Equatable, Sendable {
        public let label: String
        public let url: URL
    }

    /// Unique per delivery. Use it for `markViewed`, `dismiss` and `click`.
    public let deliveryId: String
    public let campaignRunId: String
    public let title: String
    public let body: String
    public let cta: CallToAction?
    public let createdAt: Date?
    /// After this the message is removed from `messages`. `nil` never expires.
    public let expiresAt: Date?
    /// Rendering contract version. Currently 1.
    public let renderVersion: Int?
    /// "modal", "banner", "slide-in", "inline" or "mobile-push".
    public let placement: String?
    /// Accent colour as a CSS colour string, e.g. "#6d28d9".
    public let accent: String?
    public let dismissible: Bool?

    public var id: String { deliveryId }

    public init(
        deliveryId: String,
        campaignRunId: String,
        title: String,
        body: String,
        cta: CallToAction? = nil,
        createdAt: Date? = nil,
        expiresAt: Date? = nil,
        renderVersion: Int? = nil,
        placement: String? = nil,
        accent: String? = nil,
        dismissible: Bool? = nil
    ) {
        self.deliveryId = deliveryId
        self.campaignRunId = campaignRunId
        self.title = title
        self.body = body
        self.cta = cta
        self.createdAt = createdAt
        self.expiresAt = expiresAt
        self.renderVersion = renderVersion
        self.placement = placement
        self.accent = accent
        self.dismissible = dismissible
    }

    /// Builds a message from a decoded JSON object. Returns nil without a deliveryId.
    init?(json: [String: Any]) {
        guard let deliveryId = (json["deliveryId"] as? String)?.trimmingCharacters(in: .whitespaces),
              !deliveryId.isEmpty else { return nil }
        var cta: CallToAction?
        if let c = json["cta"] as? [String: Any],
           let urlString = c["url"] as? String,
           isSafeLinkURL(urlString),
           let url = URL(string: urlString) {
            cta = CallToAction(label: (c["label"] as? String) ?? "", url: url)
        }
        self.init(
            deliveryId: deliveryId,
            campaignRunId: (json["campaignRunId"] as? String) ?? "",
            title: (json["title"] as? String) ?? "",
            body: (json["body"] as? String) ?? "",
            cta: cta,
            createdAt: parseISODate(json["createdAt"]),
            expiresAt: parseISODate(json["expiresAt"]),
            renderVersion: (json["renderVersion"] as? NSNumber)?.intValue,
            placement: json["placement"] as? String,
            accent: json["accent"] as? String,
            dismissible: json["dismissible"] as? Bool
        )
    }
}

/// False when opening `url` could run script or reach local data. A deny list,
/// the same one the OnchainSuite API uses, so relative paths and app deep links
/// (`myapp://offer/1`) keep working. Whitespace, control and invisible format
/// characters are ignored because URL parsers may drop them.
func isSafeLinkURL(_ url: String) -> Bool {
    let ignored = CharacterSet.whitespacesAndNewlines.union(.controlCharacters)
    var bare = String.UnicodeScalarView()
    bare.append(contentsOf: url.unicodeScalars.filter { !ignored.contains($0) })
    let lower = String(bare).lowercased()
    return !["javascript:", "data:", "vbscript:", "file:", "blob:"].contains { lower.hasPrefix($0) }
}

/// Live-connection state, as a UI wants to show it.
public enum ConnectionStatus: String, Equatable, Sendable {
    case idle, connecting, connected, disconnected, error
}

/// Who the current session belongs to.
public enum Identity: Equatable, Sendable {
    case user(userId: String)
    case wallet(address: String)
}

/// Interaction types reported to the server for analytics.
public enum InteractionType: String, Sendable {
    case delivered, viewed, dismissed, clicked
}

/// An error from the OnchainSuite API or the live connection.
public struct OnchainSuiteError: Error, LocalizedError, Equatable, Sendable {
    /// HTTP status, or 0 when the request never got a response.
    public let status: Int
    /// The API's error code when it sent one, else a status-based fallback.
    public let code: String
    public let message: String

    public init(status: Int, code: String, message: String) {
        self.status = status
        self.code = code
        self.message = message
    }

    public var errorDescription: String? { message }
}

/// Parses ISO-8601 with or without fractional seconds. NaN-safe: bad input is nil.
func parseISODate(_ value: Any?) -> Date? {
    guard let s = value as? String, !s.isEmpty else { return nil }
    let withFraction = ISO8601DateFormatter()
    withFraction.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let d = withFraction.date(from: s) { return d }
    let plain = ISO8601DateFormatter()
    plain.formatOptions = [.withInternetDateTime]
    return plain.date(from: s)
}
