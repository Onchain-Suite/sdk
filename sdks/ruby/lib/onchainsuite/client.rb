# frozen_string_literal: true

module OnchainSuite
  # The server-side client. Pass a secret key (`sk_live_…` / `sk_test_…`) or
  # set ONCHAINSUITE_API_KEY (and optionally ONCHAINSUITE_BASE_URL).
  #
  # `transport:` (anything with `call(method, url, headers, body, timeout)`
  # returning an OnchainSuite::Response) and `sleeper:` (a callable taking
  # seconds) are injection points for tests and proxies.
  class Client
    attr_reader :inapp

    def initialize(api_key: nil, base_url: nil, timeout: 30, max_retries: 2, transport: nil, sleeper: nil)
      key = api_key.nil? || api_key.to_s.empty? ? ENV["ONCHAINSUITE_API_KEY"] : api_key
      if key.nil? || key.to_s.strip.empty?
        raise ArgumentError, "OnchainSuite: pass a secret API key (sk_live_… / sk_test_…) or set ONCHAINSUITE_API_KEY"
      end

      url = base_url
      url = ENV["ONCHAINSUITE_BASE_URL"] if url.nil? || url.to_s.empty?
      url = HttpClient::DEFAULT_BASE_URL if url.nil? || url.to_s.empty?

      @http = HttpClient.new(
        api_key: key.to_s, base_url: url, timeout: timeout, max_retries: max_retries,
        transport: transport, sleeper: sleeper
      )
      @inapp = InApp.new(@http)
    end

    def base_url
      @http.base_url
    end

    # Never show the key.
    def inspect
      "#<#{self.class.name} base_url=#{base_url.inspect}>"
    end
    alias to_s inspect
  end
end
