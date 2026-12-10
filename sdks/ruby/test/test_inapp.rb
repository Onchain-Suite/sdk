# frozen_string_literal: true

require "test_helper"

class TestInApp < Minitest::Test
  include ClientHelpers

  def assert_common_headers(call, body:)
    h = call[:headers]
    assert_equal "Bearer #{TEST_KEY}", h["Authorization"]
    assert_equal "application/json", h["Accept"]
    assert_equal "onchainsuite-ruby/0.1.0", h["User-Agent"]
    if body
      assert_equal "application/json", h["Content-Type"]
    else
      refute h.key?("Content-Type")
    end
  end

  def test_track_full
    c = client_with(ok("accepted" => true, "deduplicated" => false))
    res = c.inapp.track("  user_1 ", "signed_up", traits: { "plan" => "pro" }, payload: { "n" => 1 },
                                                  idempotency_key: "k1", occurred_at: "2026-12-10T12:00:00.000Z")
    assert_equal({ "accepted" => true, "deduplicated" => false }, res)
    call = @transport.calls.first
    assert_equal "POST", call[:method]
    assert_equal "#{BASE}/inapp/events", call[:url]
    assert_common_headers(call, body: true)
    assert_equal({ "userId" => "user_1", "event" => "signed_up", "traits" => { "plan" => "pro" },
                   "payload" => { "n" => 1 }, "idempotencyKey" => "k1",
                   "occurredAt" => "2026-12-10T12:00:00.000Z" }, call[:json])
  end

  def test_track_minimal_omits_optionals_and_stamps_time
    c = client_with(ok)
    c.inapp.track("u", "e")
    body = @transport.calls.first[:json]
    assert_equal %w[userId event occurredAt], body.keys
    assert_match(/\A\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z\z/, body["occurredAt"])
    refute_includes @transport.calls.first[:body], "null"
  end

  def test_track_converts_time_objects
    c = client_with(ok)
    c.inapp.track("u", "e", occurred_at: Time.new(2026, 12, 10, 13, 0, 0.25r, "+01:00"))
    assert_equal "2026-12-10T12:00:00.250Z", @transport.calls.last[:json]["occurredAt"]
    c.inapp.track("u", "e", occurred_at: DateTime.new(2026, 12, 10, 12, 0, 0))
    assert_equal "2026-12-10T12:00:00.000Z", @transport.calls.last[:json]["occurredAt"]
    assert_raises(ArgumentError) { c.inapp.track("u", "e", occurred_at: 123) }
  end

  def test_track_retry_resends_same_occurred_at
    c = client_with(resp(503, {}), ok)
    c.inapp.track("u", "e")
    assert_equal 2, @transport.calls.length
    assert_equal @transport.calls[0][:body], @transport.calls[1][:body]
  end

  def test_set_traits
    c = client_with(ok("ok" => true))
    c.inapp.set_traits("user/1 é", "plan" => "pro", "old" => nil)
    call = @transport.calls.first
    assert_equal "PATCH", call[:method]
    assert_equal "#{BASE}/inapp/users/user%2F1%20%C3%A9/traits", call[:url]
    assert_common_headers(call, body: true)
    assert_equal '{"traits":{"plan":"pro","old":null}}', call[:body]
  end

  def test_set_subscription
    c = client_with(ok("ok" => true, "subscribed" => false))
    assert_equal({ "ok" => true, "subscribed" => false }, c.inapp.set_subscription("a-b_c.d~e", false))
    call = @transport.calls.first
    assert_equal "PUT", call[:method]
    assert_equal "#{BASE}/inapp/users/a-b_c.d~e/subscription", call[:url]
    assert_equal({ "subscribed" => false }, call[:json])
    assert_common_headers(call, body: true)
  end

  def test_erase_user
    c = client_with(ok("erased" => true))
    c.inapp.erase_user(" u?#1 ")
    call = @transport.calls.first
    assert_equal "DELETE", call[:method]
    assert_equal "#{BASE}/inapp/users/u%3F%231", call[:url]
    assert_nil call[:body]
    assert_common_headers(call, body: false)
  end

  def test_push_user_only_given_fields
    c = client_with(ok)
    c.inapp.push(user_id: " u1 ", title: "Hi", body: "There", cta_url: "https://x.test")
    call = @transport.calls.first
    assert_equal "POST", call[:method]
    assert_equal "#{BASE}/inapp/push", call[:url]
    assert_equal({ "userId" => "u1", "title" => "Hi", "body" => "There", "ctaUrl" => "https://x.test" }, call[:json])
  end

  def test_push_wallet_template
    c = client_with(ok)
    c.inapp.push(wallet_address: "0xabc", template_id: "tpl_1", variables: { "a" => "b" }, cta_label: "Go")
    assert_equal({ "walletAddress" => "0xabc", "templateId" => "tpl_1", "variables" => { "a" => "b" },
                   "ctaLabel" => "Go" }, @transport.calls.first[:json])
  end

  def test_validation_makes_no_request
    c = client_with(ok)
    long = "x" * 257
    [
      -> { c.inapp.track("", "e") },
      -> { c.inapp.track("   ", "e") },
      -> { c.inapp.track(nil, "e") },
      -> { c.inapp.track(long, "e") },
      -> { c.inapp.set_traits(long, {}) },
      -> { c.inapp.set_traits("u", nil) },
      -> { c.inapp.set_subscription("", true) },
      -> { c.inapp.set_subscription("u", "yes") },
      -> { c.inapp.erase_user(" ") },
      -> { c.inapp.push(title: "x") },
      -> { c.inapp.push(user_id: "u", wallet_address: "0x1") },
      -> { c.inapp.push(user_id: "  ") },
      -> { c.inapp.push(wallet_address: "") },
      -> { c.inapp.push(user_id: "  ", wallet_address: "0x1") },
      -> { c.inapp.push(user_id: long) }
    ].each_with_index do |fn, i|
      assert_raises(ArgumentError, "case #{i}") { fn.call }
    end
    assert_empty @transport.calls
    c.inapp.track("x" * 256, "e")
    assert_equal 1, @transport.calls.length
  end
end
