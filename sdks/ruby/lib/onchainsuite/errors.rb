# frozen_string_literal: true

module OnchainSuite
  # Raised for any non-2xx response, network failure or timeout.
  class Error < StandardError
    attr_reader :status, :code, :details, :request_id, :retry_after

    def initialize(message, status: 0, code: "HTTP_ERROR", details: nil, request_id: nil, retry_after: nil)
      super(message)
      @status = status
      @code = code
      @details = details
      @request_id = request_id
      @retry_after = retry_after
    end
  end

  # Raised by OnchainSuite.verify_webhook when a delivery is not authentic or too old.
  class WebhookVerificationError < StandardError; end

  STATUS_CODES = {
    401 => "UNAUTHORIZED",
    403 => "FORBIDDEN",
    404 => "NOT_FOUND",
    429 => "RATE_LIMITED"
  }.freeze

  # @api private
  module Errors
    module_function

    def fallback_code(status)
      return STATUS_CODES[status] if STATUS_CODES.key?(status)
      return "INTERNAL_ERROR" if status >= 500

      "HTTP_ERROR"
    end

    # Builds an Error from a non-2xx response. `headers` keys are lowercase.
    # Matches the Node SDK's errorFromResponse (src/server/errors.ts).
    def from_response(status, body, headers, _reason = nil, now: Time.now)
      b = body.is_a?(Hash) ? body : {}
      err = b["error"].is_a?(Hash) ? b["error"] : {}

      code = err["code"].is_a?(String) && !err["code"].empty? ? err["code"] : fallback_code(status)

      raw = err.key?("message") && !err["message"].nil? ? err["message"] : b["message"]
      message =
        if raw.is_a?(Array)
          raw.map(&:to_s).join("; ")
        elsif raw.is_a?(String) && !raw.empty?
          raw
        else
          "Request failed with status #{status}"
        end

      details = err["details"]
      # The API nests its own error object ({ code, message, details }) here.
      if details.is_a?(Hash) && details.key?("details") && (details.key?("code") || details.key?("message"))
        details = details["details"]
      end

      meta = b["meta"].is_a?(Hash) ? b["meta"] : {}
      request_id = pick_string(meta["requestId"]) || pick_string(b["requestId"]) ||
                   pick_string(headers["x-request-id"])
      request_id = nil if request_id == "unknown"

      Error.new(
        message,
        status: status,
        code: code,
        details: details,
        request_id: request_id,
        retry_after: parse_retry_after(headers["retry-after"], now)
      )
    end

    def pick_string(value)
      value.is_a?(String) && !value.empty? ? value : nil
    end

    # `Retry-After` is either delay-seconds or an HTTP-date.
    def parse_retry_after(value, now = Time.now)
      return nil if value.nil?

      v = value.to_s.strip
      return Integer(v, 10) if v =~ /\A\d+\z/

      begin
        at = Time.httpdate(v)
      rescue ArgumentError
        return nil
      end
      secs = (at - now).ceil
      secs.negative? ? 0 : secs
    end
  end
end
