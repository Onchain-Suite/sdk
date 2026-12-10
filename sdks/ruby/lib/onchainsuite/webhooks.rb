# frozen_string_literal: true

require "json"
require "openssl"

module OnchainSuite
  SIGNATURE_HEADER = "X-OnChain-Signature"
  DEFAULT_TOLERANCE = 300

  # Verifies an OnchainSuite webhook and returns the parsed event (a Hash).
  #
  #   X-OnChain-Signature: t=<unix>,v1=<hex>[,v1=<hex>…]
  #   v1 = hex(HMAC-SHA256(secret, "<t>." + raw_body))
  #
  # `raw_body` must be the exact bytes received (Rack: `request.body.read`).
  # `header` is the header value, or a Hash of request headers.
  # `now` overrides the clock (Integer Unix seconds or a Time); for tests.
  # Raises WebhookVerificationError if it is not authentic or too old.
  def self.verify_webhook(raw_body, header, secret, tolerance: DEFAULT_TOLERANCE, now: nil)
    raise ArgumentError, "verify_webhook: raw_body must be the raw request body String" unless raw_body.is_a?(String)
    unless secret.is_a?(String) && !secret.empty?
      raise ArgumentError, "verify_webhook: the endpoint signing secret is required"
    end

    value = header.is_a?(Hash) ? find_header(header) : header
    if !value.is_a?(String) || value.strip.empty?
      raise WebhookVerificationError, "Missing #{SIGNATURE_HEADER} header"
    end

    timestamp, signatures = parse_signature_header(value)

    expected = OpenSSL::HMAC.digest("SHA256", Util.utf8(secret).b, "#{timestamp}.".b + raw_body.b)
    valid = false
    signatures.each do |sig|
      # Check every candidate (no early exit) so timing does not reveal which matched.
      ok = Util.secure_compare(expected, sig)
      valid ||= ok
    end
    raise WebhookVerificationError, "Signature does not match the payload" unless valid

    now_s = now.nil? ? Time.now.to_f : (now.is_a?(Time) ? now.to_f : now.to_f)
    if (now_s - timestamp).abs > tolerance
      raise WebhookVerificationError, "Timestamp is outside the #{tolerance}s tolerance"
    end

    begin
      JSON.parse(Util.utf8(raw_body.dup))
    rescue JSON::ParserError
      raise WebhookVerificationError, "Payload is signed but is not JSON"
    end
  end

  # @api private
  def self.parse_signature_header(header)
    timestamp = nil
    signatures = []
    header.split(",").each do |part|
      k, v = part.split("=", 2)
      next if v.nil?

      k = k.strip
      v = v.strip
      if k == "t" && v =~ /\A\d+\z/
        timestamp = Integer(v, 10)
      elsif k == "v1" && v =~ /\A[0-9a-fA-F]{64}\z/
        signatures << [v].pack("H*")
      end
    end
    raise WebhookVerificationError, "Signature header has no timestamp (t=)" if timestamp.nil?
    raise WebhookVerificationError, "Signature header has no v1 signature" if signatures.empty?

    [timestamp, signatures]
  end

  # @api private
  def self.find_header(headers)
    wanted = SIGNATURE_HEADER.downcase
    rack = "HTTP_X_ONCHAIN_SIGNATURE"
    headers.each do |k, v|
      key = k.to_s
      next unless key.downcase == wanted || key == rack

      return v.is_a?(Array) ? v.first : v
    end
    nil
  end
end
