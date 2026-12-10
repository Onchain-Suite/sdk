# frozen_string_literal: true

require "test_helper"

class TestHttp < Minitest::Test
  include ClientHelpers

  def test_unwraps_envelope_and_passes_plain_body
    c = client_with(resp(200, { "success" => true, "data" => [1, 2] }))
    assert_equal [1, 2], c.inapp.erase_user("u")
    c = client_with(resp(200, { "plain" => true }))
    assert_equal({ "plain" => true }, c.inapp.erase_user("u"))
    c = client_with(resp(204, ""))
    assert_nil c.inapp.erase_user("u")
  end

  def test_error_envelope
    c = client_with(resp(422, { "success" => false,
                                "error" => { "code" => "PERSONAL_IDENTIFIER_REJECTED", "message" => "no email",
                                             "details" => { "field" => "traits.email" } } },
                         headers: { "x-request-id" => "req_1" }))
    e = assert_raises(OnchainSuite::Error) { c.inapp.set_traits("u", "email" => "a@b.test") }
    assert_equal 422, e.status
    assert_equal "PERSONAL_IDENTIFIER_REJECTED", e.code
    assert_equal "no email", e.message
    assert_equal({ "field" => "traits.email" }, e.details)
    assert_equal "req_1", e.request_id
    assert_nil e.retry_after
  end

  def test_message_array_and_top_level_message
    c = client_with(resp(400, { "message" => %w[a b] }))
    e = assert_raises(OnchainSuite::Error) { c.inapp.erase_user("u") }
    assert_equal "a; b", e.message
    assert_equal "HTTP_ERROR", e.code
    c = client_with(resp(400, { "error" => { "message" => %w[x y] } }))
    assert_equal "x; y", assert_raises(OnchainSuite::Error) { c.inapp.erase_user("u") }.message
    c = client_with(resp(400, { "message" => "top" }))
    assert_equal "top", assert_raises(OnchainSuite::Error) { c.inapp.erase_user("u") }.message
  end

  def test_message_fallback_ignores_reason
    c = client_with(resp(404, "", reason: "Not Found"))
    e = assert_raises(OnchainSuite::Error) { c.inapp.erase_user("u") }
    assert_equal "Request failed with status 404", e.message
    assert_equal "NOT_FOUND", e.code
    c = client_with(resp(400, { "error" => { "message" => "" }, "message" => "" }))
    assert_equal "Request failed with status 400", assert_raises(OnchainSuite::Error) { c.inapp.erase_user("u") }.message
  end

  def test_code_from_body_only_when_non_empty_string
    c = client_with(resp(400, { "error" => { "code" => "" } }))
    assert_equal "HTTP_ERROR", assert_raises(OnchainSuite::Error) { c.inapp.erase_user("u") }.code
    c = client_with(resp(400, { "error" => { "code" => 12 } }))
    assert_equal "HTTP_ERROR", assert_raises(OnchainSuite::Error) { c.inapp.erase_user("u") }.code
  end

  def test_nested_details_unwrapped_one_level
    nested = { "error" => { "code" => "VALIDATION", "details" => { "code" => "X", "message" => "m",
                                                                   "details" => { "field" => "f" } } } }
    c = client_with(resp(400, nested))
    assert_equal({ "field" => "f" }, assert_raises(OnchainSuite::Error) { c.inapp.erase_user("u") }.details)

    only_msg = { "error" => { "details" => { "message" => "m", "details" => [1] } } }
    c = client_with(resp(400, only_msg))
    assert_equal [1], assert_raises(OnchainSuite::Error) { c.inapp.erase_user("u") }.details

    plain = { "error" => { "details" => { "details" => "x", "other" => 1 } } }
    c = client_with(resp(400, plain))
    assert_equal({ "details" => "x", "other" => 1 }, assert_raises(OnchainSuite::Error) { c.inapp.erase_user("u") }.details)
  end

  def test_request_id_precedence
    h = { "x-request-id" => "hdr" }
    cases = [
      [{ "meta" => { "requestId" => "meta" }, "requestId" => "body" }, "meta"],
      [{ "meta" => { "requestId" => "" }, "requestId" => "body" }, "body"],
      [{ "requestId" => "" }, "hdr"],
      [{}, "hdr"],
      [{ "meta" => { "requestId" => "unknown" } }, nil]
    ]
    cases.each do |body, want|
      c = client_with(resp(400, body, headers: h))
      e = assert_raises(OnchainSuite::Error) { c.inapp.erase_user("u") }
      want.nil? ? assert_nil(e.request_id) : assert_equal(want, e.request_id)
    end
    c = client_with(resp(400, {}, headers: { "x-request-id" => "unknown" }))
    assert_nil assert_raises(OnchainSuite::Error) { c.inapp.erase_user("u") }.request_id
  end

  def test_retry_after_parsing
    assert_equal 7, OnchainSuite::Errors.parse_retry_after("7")
    now = Time.utc(2026, 12, 10, 12, 0, 0)
    assert_equal 30, OnchainSuite::Errors.parse_retry_after((now + 30).httpdate, now)
    assert_equal 0, OnchainSuite::Errors.parse_retry_after((now - 30).httpdate, now)
    assert_nil OnchainSuite::Errors.parse_retry_after("soon")
    assert_nil OnchainSuite::Errors.parse_retry_after(nil)
  end

  def test_429_retries_with_retry_after_then_succeeds
    c = client_with(resp(429, { "error" => { "code" => "RATE_LIMITED" } }, headers: { "retry-after" => "3" }),
                    ok("ok" => true))
    assert_equal({ "ok" => true }, c.inapp.set_subscription("u", true))
    assert_equal 2, @transport.calls.length
    assert_equal [3], @sleeps
  end

  def test_429_retry_after_capped_at_30
    c = client_with(resp(429, {}, headers: { "retry-after" => "120" }), ok)
    c.inapp.erase_user("u")
    assert_equal [30], @sleeps
  end

  def test_429_gives_up_after_max_retries
    c = client_with(resp(429, {}, headers: { "retry-after" => "1" }), max_retries: 2)
    e = assert_raises(OnchainSuite::Error) { c.inapp.push(user_id: "u", title: "t") }
    assert_equal "RATE_LIMITED", e.code
    assert_equal 1, e.retry_after
    assert_equal 3, @transport.calls.length
    assert_equal [1, 1], @sleeps
  end

  def test_backoff_without_retry_after
    c = client_with(resp(429, {}), max_retries: 3)
    assert_raises(OnchainSuite::Error) { c.inapp.erase_user("u") }
    assert_equal 3, @sleeps.length
    [0.5, 1.0, 2.0].each_with_index do |base, i|
      assert_operator @sleeps[i], :>=, base * 0.75
      assert_operator @sleeps[i], :<=, base * 1.25
    end
  end

  def test_max_retries_zero
    c = client_with(resp(429, {}), max_retries: 0)
    assert_raises(OnchainSuite::Error) { c.inapp.erase_user("u") }
    assert_equal 1, @transport.calls.length
    assert_empty @sleeps
  end

  def test_5xx_retried_only_for_track
    c = client_with(resp(500, {}), ok)
    c.inapp.track("u", "e")
    assert_equal 2, @transport.calls.length

    [-> (cl) { cl.inapp.set_traits("u", "a" => 1) }, -> (cl) { cl.inapp.set_subscription("u", true) },
     -> (cl) { cl.inapp.erase_user("u") }, -> (cl) { cl.inapp.push(user_id: "u", title: "t") }].each do |fn|
      c = client_with(resp(503, {}), ok)
      e = assert_raises(OnchainSuite::Error) { fn.call(c) }
      assert_equal "INTERNAL_ERROR", e.code
      assert_equal 1, @transport.calls.length
    end
  end

  def test_network_error_and_timeout
    c = client_with(Errno::ECONNREFUSED.new, max_retries: 0)
    e = assert_raises(OnchainSuite::Error) { c.inapp.erase_user("u") }
    assert_equal "NETWORK_ERROR", e.code
    assert_equal 0, e.status

    c = client_with(OnchainSuite::TransportTimeout.new, max_retries: 0)
    assert_equal "TIMEOUT", assert_raises(OnchainSuite::Error) { c.inapp.erase_user("u") }.code

    c = client_with(SocketError.new("dns"), ok)
    assert c.inapp.track("u", "e")
    assert_equal 2, @transport.calls.length

    c = client_with(SocketError.new("dns"), ok)
    assert_raises(OnchainSuite::Error) { c.inapp.push(user_id: "u", title: "t") }
    assert_equal 1, @transport.calls.length
  end

  def test_errors_and_inspect_never_contain_key
    c = client_with(resp(401, { "message" => "bad key" }))
    e = assert_raises(OnchainSuite::Error) { c.inapp.erase_user("u") }
    refute_includes e.message, TEST_KEY
    refute_includes c.inspect, TEST_KEY
    refute_includes c.inapp.inspect, TEST_KEY
  end

  def test_env_fallback_and_missing_key
    old_key = ENV["ONCHAINSUITE_API_KEY"]
    old_url = ENV["ONCHAINSUITE_BASE_URL"]
    ENV["ONCHAINSUITE_API_KEY"] = "sk_test_from_env"
    ENV["ONCHAINSUITE_BASE_URL"] = "https://env.example.test/api/v1/"
    t = FakeTransport.new(ok)
    c = OnchainSuite::Client.new(transport: t)
    c.inapp.erase_user("u")
    assert_equal "https://env.example.test/api/v1/inapp/users/u", t.calls[0][:url]
    assert_equal "Bearer sk_test_from_env", t.calls[0][:headers]["Authorization"]
    assert_equal 30, t.calls[0][:timeout]

    ENV.delete("ONCHAINSUITE_API_KEY")
    ENV.delete("ONCHAINSUITE_BASE_URL")
    assert_raises(ArgumentError) { OnchainSuite::Client.new }
    assert_equal "https://api.onchainsuite.com/api/v1", OnchainSuite::Client.new(api_key: "sk_test_x").base_url
  ensure
    old_key.nil? ? ENV.delete("ONCHAINSUITE_API_KEY") : ENV["ONCHAINSUITE_API_KEY"] = old_key
    old_url.nil? ? ENV.delete("ONCHAINSUITE_BASE_URL") : ENV["ONCHAINSUITE_BASE_URL"] = old_url
  end
end
