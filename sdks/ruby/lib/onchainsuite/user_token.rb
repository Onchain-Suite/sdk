# frozen_string_literal: true

require "json"
require "base64"
require "openssl"

module OnchainSuite
  MAX_TOKEN_LIFETIME = 60 * 60 * 24 * 30
  JWT_HEADER = '{"alg":"HS256","typ":"JWT"}'

  # Signs a user token on YOUR server for the browser SDK's
  # `identify({ userId, userToken })`: an HS256 JWT `{sub, iat, exp}` keyed
  # with the environment's user signing secret (`uis_live_…` / `uis_test_…`).
  # Never ship the secret to a browser.
  #
  # `now` overrides the clock (Integer Unix seconds or a Time); for tests.
  def self.create_user_token(user_id, signing_secret, expires_in: 3600, now: nil)
    sub = Util.require_user_id(user_id, "create_user_token")
    unless signing_secret.is_a?(String) && signing_secret =~ /\Auis_(live|test)_/
      raise ArgumentError,
            "create_user_token: pass the user signing secret (uis_live_… / uis_test_…), not an API key"
    end

    lifetime = whole_number(expires_in)
    if lifetime.nil? || lifetime < 1 || lifetime > MAX_TOKEN_LIFETIME
      raise ArgumentError, "create_user_token: expires_in must be whole seconds from 1 to #{MAX_TOKEN_LIFETIME}"
    end

    iat = unix_seconds(now)
    header = b64url(JWT_HEADER)
    # Insertion order is kept, and JSON.generate leaves non-ASCII as raw UTF-8.
    payload = b64url(JSON.generate("sub" => sub, "iat" => iat, "exp" => iat + lifetime))
    signing_input = "#{header}.#{payload}"
    sig = OpenSSL::HMAC.digest("SHA256", Util.utf8(signing_secret).b, signing_input)
    "#{signing_input}.#{b64url(sig)}"
  end

  # @api private
  def self.b64url(str)
    Base64.urlsafe_encode64(str.b, padding: false)
  end

  # @api private
  def self.whole_number(value)
    return value if value.is_a?(Integer)
    return value.to_i if value.is_a?(Float) && value.finite? && value == value.floor

    nil
  end

  # @api private
  def self.unix_seconds(now)
    case now
    when nil then Time.now.to_i
    when Integer then now
    when Numeric then now.floor
    when Time then now.to_i
    else raise ArgumentError, "now must be Unix seconds or a Time"
    end
  end
end
