# frozen_string_literal: true

require "minitest/autorun"
require "json"
require "onchainsuite"

VECTORS_PATH = File.expand_path("../../contract/vectors.json", __dir__)
VECTORS = JSON.parse(File.read(VECTORS_PATH, encoding: "UTF-8"))

# Records every request and answers from a queue of OnchainSuite::Response.
class FakeTransport
  attr_reader :calls

  def initialize(*responses)
    @responses = responses
    @calls = []
  end

  def call(method, url, headers, body, timeout)
    @calls << { method: method, url: url, headers: headers, body: body, timeout: timeout,
                json: body.nil? ? nil : JSON.parse(body) }
    r = @responses.length > 1 ? @responses.shift : @responses.first
    raise r if r.is_a?(Exception) || (r.is_a?(Class) && r <= Exception)

    r
  end
end

module ClientHelpers
  TEST_KEY = "sk_test_unit_dummy"
  BASE = "https://api.example.test/api/v1"

  # Ruby 3 passes a braceless hash with string keys (ok("ok" => true)) as
  # keywords, so collect those back into the data hash.
  def ok(data = nil, status: 200, headers: {}, **extra)
    data ||= extra.empty? ? { "accepted" => true } : extra.each_with_object({}) { |(k, v), h| h[k.to_s] = v }
    OnchainSuite::Response.new(status, headers, JSON.generate("success" => true, "data" => data), "OK")
  end

  def resp(status, body, headers: {}, reason: nil)
    text = body.is_a?(String) ? body : JSON.generate(body)
    OnchainSuite::Response.new(status, headers, text, reason)
  end

  def client_with(*responses, max_retries: 2)
    @transport = FakeTransport.new(*responses)
    @sleeps = []
    OnchainSuite::Client.new(api_key: TEST_KEY, base_url: BASE, max_retries: max_retries,
                             transport: @transport, sleeper: ->(s) { @sleeps << s })
  end
end
