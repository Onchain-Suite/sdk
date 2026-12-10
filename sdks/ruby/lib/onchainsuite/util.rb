# frozen_string_literal: true

require "time"
require "date"
require "openssl"

module OnchainSuite
  # @api private
  module Util
    module_function

    MAX_USER_ID = 256

    # Trims and checks a user ID; raises ArgumentError before any network call.
    def require_user_id(user_id, fn)
      id = user_id.is_a?(String) ? utf8(user_id).strip : ""
      raise ArgumentError, "#{fn}: user_id is required" if id.empty?
      raise ArgumentError, "#{fn}: user_id must be at most #{MAX_USER_ID} characters" if id.length > MAX_USER_ID

      id
    end

    def utf8(str)
      return str if str.encoding == Encoding::UTF_8

      # Binary or mislabelled (e.g. US-ASCII locale) strings holding UTF-8 bytes
      # are relabelled; anything else is transcoded.
      forced = str.dup.force_encoding(Encoding::UTF_8)
      return forced if forced.valid_encoding? && [Encoding::ASCII_8BIT, Encoding::US_ASCII].include?(str.encoding)

      str.encode(Encoding::UTF_8)
    end

    # RFC 3986: unreserved characters stay literal, every other byte is %XX.
    def encode_path_segment(str)
      utf8(str).b.gsub(/[^A-Za-z0-9\-._~]/n) { |c| format("%%%02X", c.ord) }
    end

    # ISO 8601 UTC with milliseconds and Z.
    def iso8601_ms(time)
      time.getutc.strftime("%Y-%m-%dT%H:%M:%S.%LZ")
    end

    def to_time(value)
      case value
      when Time then value
      when DateTime then value.to_time
      when Date then Time.utc(value.year, value.month, value.day)
      end
    end

    # Constant time for equal-length strings.
    def secure_compare(a, b)
      a = a.b
      b = b.b
      return false unless a.bytesize == b.bytesize

      if OpenSSL.respond_to?(:fixed_length_secure_compare)
        OpenSSL.fixed_length_secure_compare(a, b)
      else
        diff = 0
        a.bytes.zip(b.bytes) { |x, y| diff |= x ^ y }
        diff.zero?
      end
    end
  end
end
