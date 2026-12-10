# frozen_string_literal: true

require "test_helper"

class TestUserTokenVectors < Minitest::Test
  V = VECTORS.fetch("userToken")

  def test_every_token_case
    V.fetch("cases").each do |c|
      token = OnchainSuite.create_user_token(c["userId"], V["signingSecret"], expires_in: c["expiresIn"], now: c["iat"])
      assert_equal c["token"], token, "token for #{c['userId'].inspect}"
    end
  end

  def test_non_ascii_payload_is_raw_utf8
    c = V.fetch("cases")[1]
    token = OnchainSuite.create_user_token(c["userId"], V["signingSecret"], expires_in: c["expiresIn"], now: c["iat"])
    part = token.split(".")[1]
    payload = Base64.urlsafe_decode64(part + "=" * (-part.length % 4)).force_encoding("UTF-8")
    refute_includes payload, "\\u"
    assert_includes payload, c["userId"]
  end

  def test_header_and_payload_shape
    t = OnchainSuite.create_user_token("user_123", V["signingSecret"], now: 1_765_368_000)
    h, p, = t.split(".")
    refute_includes t, "="
    assert_equal '{"alg":"HS256","typ":"JWT"}', Base64.urlsafe_decode64(h)
    assert_equal '{"sub":"user_123","iat":1765368000,"exp":1765371600}', Base64.urlsafe_decode64(p + "=" * (-p.length % 4))
  end

  def test_every_reject_case
    V.fetch("reject").each do |c|
      secret = c["signingSecret"] || V["signingSecret"]
      opts = c.key?("expiresIn") ? { expires_in: c["expiresIn"] } : {}
      assert_raises(ArgumentError, c["reason"]) do
        OnchainSuite.create_user_token(c["userId"], secret, now: 1_765_368_000, **opts)
      end
    end
  end

  def test_more_rejects
    s = V["signingSecret"]
    assert_raises(ArgumentError) { OnchainSuite.create_user_token("   ", s) }
    assert_raises(ArgumentError) { OnchainSuite.create_user_token(nil, s) }
    assert_raises(ArgumentError) { OnchainSuite.create_user_token("u", nil) }
    assert_raises(ArgumentError) { OnchainSuite.create_user_token("u", "uis_prod_x") }
    assert_raises(ArgumentError) { OnchainSuite.create_user_token("u", s, expires_in: 1.5) }
    assert_raises(ArgumentError) { OnchainSuite.create_user_token("u", s, expires_in: "60") }
    assert OnchainSuite.create_user_token("u", s, expires_in: 2_592_000)
    assert OnchainSuite.create_user_token("x" * 256, s)
  end

  def test_trims_user_id
    s = V["signingSecret"]
    assert_equal OnchainSuite.create_user_token("user_123", s, now: 1), OnchainSuite.create_user_token("  user_123 ", s, now: 1)
  end

  def test_now_accepts_time
    s = V["signingSecret"]
    assert_equal OnchainSuite.create_user_token("u", s, now: 1_765_368_000),
                 OnchainSuite.create_user_token("u", s, now: Time.at(1_765_368_000))
  end
end

class TestWebhookVectors < Minitest::Test
  V = VECTORS.fetch("webhook")

  def test_every_valid_case
    V.fetch("valid").each do |c|
      event = OnchainSuite.verify_webhook(V["body"], c["header"], V["secret"], tolerance: V["toleranceSeconds"], now: c["now"])
      assert_equal "evt_1", event["id"]
      assert_equal "email.delivered", event["type"]
    end
  end

  def test_every_invalid_case
    V.fetch("invalid").each do |c|
      assert_raises(OnchainSuite::WebhookVerificationError, c["reason"]) do
        OnchainSuite.verify_webhook(V["body"], c["header"], V["secret"], tolerance: V["toleranceSeconds"], now: c["now"])
      end
    end
  end

  def test_nil_header_and_headers_hash
    assert_raises(OnchainSuite::WebhookVerificationError) do
      OnchainSuite.verify_webhook(V["body"], nil, V["secret"], now: 1_765_368_000)
    end
    good = V["valid"][0]
    ev = OnchainSuite.verify_webhook(V["body"], { "X-OnChain-Signature" => good["header"] }, V["secret"], now: good["now"])
    assert_equal "evt_1", ev["id"]
    ev = OnchainSuite.verify_webhook(V["body"], { "HTTP_X_ONCHAIN_SIGNATURE" => good["header"] }, V["secret"], now: good["now"])
    assert_equal "evt_1", ev["id"]
  end

  def test_tampered_body_and_wrong_secret
    good = V["valid"][0]
    assert_raises(OnchainSuite::WebhookVerificationError) do
      OnchainSuite.verify_webhook(V["body"] + " ", good["header"], V["secret"], now: good["now"])
    end
    assert_raises(OnchainSuite::WebhookVerificationError) do
      OnchainSuite.verify_webhook(V["body"], good["header"], "whsec_other", now: good["now"])
    end
  end

  def test_binary_body_and_time_now
    good = V["valid"][0]
    ev = OnchainSuite.verify_webhook(V["body"].b, good["header"], V["secret"], now: Time.at(good["now"]))
    assert_equal "m_1", ev["data"]["messageId"]
  end

  def test_secret_required
    assert_raises(ArgumentError) { OnchainSuite.verify_webhook(V["body"], "t=1,v1=" + "0" * 64, "") }
  end
end
