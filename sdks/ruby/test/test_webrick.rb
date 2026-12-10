# frozen_string_literal: true

require "test_helper"
require "webrick"
require "socket"

# Answers every method from a queue and records what it received.
class RecordingServlet < WEBrick::HTTPServlet::AbstractServlet
  def initialize(server, requests, queue)
    super(server)
    @requests = requests
    @queue = queue
  end

  def service(req, res)
    @requests << { method: req.request_method, path: req.unparsed_uri, body: req.body,
                   auth: req["Authorization"], ctype: req["Content-Type"], accept: req["Accept"],
                   ua: req["User-Agent"] }
    status, headers, body = @queue.shift || [200, {}, '{"success":true,"data":{"ok":true}}']
    res.status = status
    headers.each { |k, v| res[k] = v }
    res["Content-Type"] = "application/json"
    res.body = body
  end
end

# End to end over the real Net::HTTP transport against a local WEBrick server.
class TestWebrick < Minitest::Test
  def setup
    @requests = []
    @queue = []
    log = WEBrick::Log.new(File::NULL)
    @server = WEBrick::HTTPServer.new(Port: 0, BindAddress: "127.0.0.1", Logger: log, AccessLog: [])
    @server.mount("/", RecordingServlet, @requests, @queue)
    @thread = Thread.new { @server.start }
    port = @server.config[:Port]
    @sleeps = []
    @client = OnchainSuite::Client.new(api_key: "sk_test_local", base_url: "http://127.0.0.1:#{port}/api/v1",
                                       timeout: 5, sleeper: ->(s) { @sleeps << s })
  end

  def teardown
    @server.shutdown
    @thread.join(5)
  end

  def test_methods_paths_headers_bodies
    @client.inapp.track("u 1", "e", idempotency_key: "k", occurred_at: "2026-12-10T12:00:00.000Z")
    @client.inapp.set_traits("u/1", "plan" => nil)
    @client.inapp.set_subscription("u", true)
    @client.inapp.erase_user("ü")
    @client.inapp.push(wallet_address: "0xabc", title: "t")

    assert_equal [
      ["POST", "/api/v1/inapp/events"],
      ["PATCH", "/api/v1/inapp/users/u%2F1/traits"],
      ["PUT", "/api/v1/inapp/users/u/subscription"],
      ["DELETE", "/api/v1/inapp/users/%C3%BC"],
      ["POST", "/api/v1/inapp/push"]
    ], @requests.map { |r| [r[:method], r[:path]] }

    assert_equal({ "userId" => "u 1", "event" => "e", "idempotencyKey" => "k",
                   "occurredAt" => "2026-12-10T12:00:00.000Z" }, JSON.parse(@requests[0][:body]))
    assert_equal '{"traits":{"plan":null}}', @requests[1][:body]
    @requests.each do |r|
      assert_equal "Bearer sk_test_local", r[:auth]
      assert_equal "application/json", r[:accept]
      assert_equal "onchainsuite-ruby/0.1.0", r[:ua]
    end
    assert_equal "application/json", @requests[0][:ctype]
    assert_nil @requests[3][:body]
  end

  def test_429_then_success_and_error_mapping
    @queue << [429, { "Retry-After" => "2", "X-Request-Id" => "req_9" }, '{"error":{"code":"RATE_LIMITED","message":"slow down"}}']
    assert_equal({ "ok" => true }, @client.inapp.set_subscription("u", false))
    assert_equal [2], @sleeps
    assert_equal 2, @requests.length

    @queue << [409, { "X-Request-Id" => "req_10" }, '{"success":false,"error":{"message":"dup","details":{"a":1}}}']
    e = assert_raises(OnchainSuite::Error) { @client.inapp.erase_user("u") }
    assert_equal ["HTTP_ERROR", "dup", { "a" => 1 }, "req_10", 409], [e.code, e.message, e.details, e.request_id, e.status]
  end

  def test_connection_refused_is_network_error
    probe = TCPServer.new("127.0.0.1", 0)
    port = probe.addr[1]
    probe.close
    c = OnchainSuite::Client.new(api_key: "sk_test_local", base_url: "http://127.0.0.1:#{port}", max_retries: 0)
    assert_equal "NETWORK_ERROR", assert_raises(OnchainSuite::Error) { c.inapp.erase_user("u") }.code
  end
end
