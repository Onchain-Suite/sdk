# frozen_string_literal: true

# Live check against staging. Reads ONCHAINSUITE_API_KEY, ONCHAINSUITE_BASE_URL
# and ONCHAINSUITE_USER_SIGNING_SECRET. Prints PASS/FAIL per step, exits 1 on
# any failure, and never prints the key or the secret.
#
#   ruby -Ilib examples/live_check.rb

$LOAD_PATH.unshift(File.expand_path("../lib", __dir__))
require "onchainsuite"
require "securerandom"

%w[ONCHAINSUITE_API_KEY ONCHAINSUITE_BASE_URL ONCHAINSUITE_USER_SIGNING_SECRET].each do |name|
  next unless ENV[name].nil? || ENV[name].empty?

  warn "missing #{name}"
  exit 1
end

client = OnchainSuite::Client.new
secret = ENV["ONCHAINSUITE_USER_SIGNING_SECRET"]
user_id = "sdk_ruby_live_#{SecureRandom.hex(6)}"
idem = "sdk-ruby-live-#{SecureRandom.hex(8)}"
failures = 0

step = lambda do |name, &blk|
  begin
    ok, note = blk.call
    if ok
      puts "PASS #{name}"
    else
      failures += 1
      puts "FAIL #{name}#{note ? " (#{note})" : ''}"
    end
  rescue OnchainSuite::Error => e
    failures += 1
    puts "FAIL #{name} (#{e.status} #{e.code}: #{e.message})"
  rescue StandardError => e
    failures += 1
    puts "FAIL #{name} (#{e.class})"
  end
end

describe = ->(v) { v.is_a?(Hash) ? v.keys.sort.join(",") : v.class.name }

step.call("track") do
  r = client.inapp.track(user_id, "sdk_live_check", traits: { "plan" => "pro" },
                                                    payload: { "source" => "ruby" }, idempotency_key: idem)
  [r.is_a?(Hash) && r["accepted"] != false, "response #{describe.call(r)}"]
end

step.call("track again (deduplicated)") do
  r = client.inapp.track(user_id, "sdk_live_check", idempotency_key: idem)
  [r.is_a?(Hash) && r["deduplicated"] == true, "deduplicated=#{r.is_a?(Hash) ? r['deduplicated'].inspect : '?'}"]
end

step.call("set trait") do
  client.inapp.set_traits(user_id, "tier" => "gold")
  [true, nil]
end

step.call("unset trait") do
  client.inapp.set_traits(user_id, "tier" => nil)
  [true, nil]
end

step.call("unsubscribe") do
  r = client.inapp.set_subscription(user_id, false)
  [!r.is_a?(Hash) || r["subscribed"] != true, "subscribed=#{r.is_a?(Hash) ? r['subscribed'].inspect : '?'}"]
end

step.call("resubscribe") do
  r = client.inapp.set_subscription(user_id, true)
  [!r.is_a?(Hash) || r["subscribed"] != false, "subscribed=#{r.is_a?(Hash) ? r['subscribed'].inspect : '?'}"]
end

step.call("email trait rejected") do
  begin
    client.inapp.set_traits(user_id, "email" => "someone@example.com")
    [false, "no error raised"]
  rescue OnchainSuite::Error => e
    [e.code == "PERSONAL_IDENTIFIER_REJECTED", "code #{e.code}"]
  end
end

step.call("push") do
  client.inapp.push(user_id: user_id, title: "SDK live check", body: "Ruby SDK live check")
  [true, nil]
end

step.call("erase") do
  client.inapp.erase_user(user_id)
  [true, nil]
end

step.call("create_user_token") do
  token = OnchainSuite.create_user_token(user_id, secret, expires_in: 600)
  [token.split(".").length == 3, "malformed token"]
end

exit(failures.zero? ? 0 : 1)
