# frozen_string_literal: true

require "net/http"
require "uri"
require "json"
require "openssl"

module OnchainSuite
  # What a transport returns. `headers` keys are lowercase strings.
  Response = Struct.new(:status, :headers, :body, :reason)

  # Raised by a transport when the request timed out.
  class TransportTimeout < StandardError; end

  # Default transport: one request over Net::HTTP.
  class NetHttpTransport
    NETWORK_ERRORS = [
      SocketError, IOError, EOFError, SystemCallError,
      OpenSSL::SSL::SSLError, Net::HTTPBadResponse, Net::ProtocolError
    ].freeze

    TIMEOUT_ERRORS = [Net::OpenTimeout, Net::ReadTimeout].tap do |list|
      list << Net::WriteTimeout if defined?(Net::WriteTimeout)
    end.freeze

    METHODS = {
      "GET" => Net::HTTP::Get,
      "POST" => Net::HTTP::Post,
      "PUT" => Net::HTTP::Put,
      "PATCH" => Net::HTTP::Patch,
      "DELETE" => Net::HTTP::Delete
    }.freeze

    def call(method, url, headers, body, timeout)
      uri = URI.parse(url)
      http = Net::HTTP.new(uri.host, uri.port)
      http.use_ssl = uri.scheme == "https"
      http.open_timeout = timeout
      http.read_timeout = timeout
      http.write_timeout = timeout if http.respond_to?(:write_timeout=)

      req = METHODS.fetch(method).new(uri.request_uri)
      headers.each { |k, v| req[k] = v }
      req.body = body unless body.nil?

      res = http.start { |conn| conn.request(req) }
      hdrs = {}
      res.each_header { |k, v| hdrs[k.downcase] = v }
      Response.new(res.code.to_i, hdrs, res.body.to_s, res.message)
    rescue *TIMEOUT_ERRORS => e
      raise TransportTimeout, e.class.name
    end
  end

  # @api private
  # Auth, the `{ success, data }` envelope, errors and retries.
  class HttpClient
    DEFAULT_BASE_URL = "https://api.onchainsuite.com/api/v1"
    MAX_RETRY_AFTER = 30
    USER_AGENT = "onchainsuite-ruby/#{VERSION}"

    attr_reader :base_url, :timeout, :max_retries

    def initialize(api_key:, base_url:, timeout:, max_retries:, transport:, sleeper:)
      @api_key = api_key
      @base_url = base_url.to_s.sub(%r{/+\z}, "")
      @timeout = timeout
      @max_retries = [Integer(max_retries), 0].max
      @transport = transport || NetHttpTransport.new
      @sleeper = sleeper || ->(seconds) { Kernel.sleep(seconds) }
    end

    # Keep the key out of inspect output.
    def inspect
      "#<#{self.class.name} base_url=#{@base_url.inspect}>"
    end

    def request(method, path, body: nil, safe_to_repeat: false)
      url = @base_url + path
      headers = {
        "Authorization" => "Bearer #{@api_key}",
        "Accept" => "application/json",
        "User-Agent" => USER_AGENT
      }
      payload = nil
      unless body.nil?
        headers["Content-Type"] = "application/json"
        payload = JSON.generate(body)
      end

      attempt = 0
      loop do
        error = attempt_once(method, url, headers, payload) { |data| return data }

        retryable = error.status == 429 ||
                    (safe_to_repeat && (error.status >= 500 || error.status.zero?))
        raise error if !retryable || attempt >= @max_retries

        @sleeper.call(delay_for(error, attempt))
        attempt += 1
      end
    end

    private

    # Yields the unwrapped data on success, otherwise returns the Error.
    def attempt_once(method, url, headers, payload)
      res =
        begin
          @transport.call(method, url, headers, payload, @timeout)
        rescue TransportTimeout
          return Error.new("Request timed out after #{@timeout} s", status: 0, code: "TIMEOUT")
        rescue *NetHttpTransport::NETWORK_ERRORS => e
          return Error.new("Network error: #{e.class.name}: #{e.message}", status: 0, code: "NETWORK_ERROR")
        end

      parsed = parse_json(res.body)
      yield unwrap(parsed) if res.status >= 200 && res.status < 300
      Errors.from_response(res.status, parsed, res.headers || {}, res.reason)
    end

    def delay_for(error, attempt)
      return [error.retry_after, MAX_RETRY_AFTER].min unless error.retry_after.nil?

      base = [0.5 * (2**attempt), 8.0].min
      base * (0.75 + rand * 0.5)
    end

    def parse_json(text)
      return nil if text.nil? || text.empty?

      JSON.parse(text)
    rescue JSON::ParserError
      text
    end

    def unwrap(body)
      if body.is_a?(Hash) && body.key?("success") && body.key?("data")
        body["data"]
      else
        body
      end
    end
  end
end
