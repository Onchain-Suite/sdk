# frozen_string_literal: true

module OnchainSuite
  # `client.inapp`: in-app messages for web2 users (no wallet), addressed by
  # YOUR user ID. Traits and payloads must not carry personal data (email,
  # phone, name, address); the API rejects those with
  # `PERSONAL_IDENTIFIER_REJECTED`. An `sk_test_` key validates and writes nothing.
  class InApp
    def initialize(http)
      @http = http
    end

    def inspect
      "#<#{self.class.name}>"
    end

    # POST /inapp/events. Records an event; matching journeys start.
    # Safe to retry: the server dedupes on the idempotency key, or on
    # event + user + occurred_at, which is stamped once here.
    def track(user_id, event, traits: nil, payload: nil, idempotency_key: nil, occurred_at: nil)
      id = Util.require_user_id(user_id, "inapp.track")
      body = { "userId" => id, "event" => event }
      body["traits"] = traits unless traits.nil?
      body["payload"] = payload unless payload.nil?
      body["idempotencyKey"] = idempotency_key unless idempotency_key.nil?
      body["occurredAt"] = stamp(occurred_at)
      @http.request("POST", "/inapp/events", body: body, safe_to_repeat: true)
    end

    # PATCH /inapp/users/{user_id}/traits. Merges traits; a nil value removes one.
    def set_traits(user_id, traits)
      id = Util.require_user_id(user_id, "inapp.set_traits")
      raise ArgumentError, "inapp.set_traits: traits must be a Hash" unless traits.is_a?(Hash)

      @http.request("PATCH", "/inapp/users/#{Util.encode_path_segment(id)}/traits", body: { "traits" => traits })
    end

    # PUT /inapp/users/{user_id}/subscription. false opts the user out, true back in.
    def set_subscription(user_id, subscribed)
      id = Util.require_user_id(user_id, "inapp.set_subscription")
      unless subscribed == true || subscribed == false
        raise ArgumentError, "inapp.set_subscription: subscribed must be true or false"
      end

      @http.request("PUT", "/inapp/users/#{Util.encode_path_segment(id)}/subscription",
                    body: { "subscribed" => subscribed })
    end

    # DELETE /inapp/users/{user_id}. Erases everything held for the user. Cannot be undone.
    def erase_user(user_id)
      id = Util.require_user_id(user_id, "inapp.erase_user")
      @http.request("DELETE", "/inapp/users/#{Util.encode_path_segment(id)}")
    end

    # POST /inapp/push. One in-app message to a user ID or a wallet (exactly one).
    def push(user_id: nil, wallet_address: nil, title: nil, body: nil, template_id: nil,
             variables: nil, cta_label: nil, cta_url: nil)
      has_user = user_id.is_a?(String) && !user_id.strip.empty?
      has_wallet = wallet_address.is_a?(String) && !wallet_address.strip.empty?
      if has_user == has_wallet || (!has_user && !user_id.nil?) || (!has_wallet && !wallet_address.nil?)
        raise ArgumentError, "inapp.push: give exactly one of user_id or wallet_address"
      end

      req = {}
      req["userId"] = Util.require_user_id(user_id, "inapp.push") if has_user
      req["walletAddress"] = wallet_address.strip if has_wallet
      req["title"] = title unless title.nil?
      req["body"] = body unless body.nil?
      req["templateId"] = template_id unless template_id.nil?
      req["variables"] = variables unless variables.nil?
      req["ctaLabel"] = cta_label unless cta_label.nil?
      req["ctaUrl"] = cta_url unless cta_url.nil?
      @http.request("POST", "/inapp/push", body: req)
    end

    private

    def stamp(occurred_at)
      return Util.iso8601_ms(Time.now) if occurred_at.nil?
      return occurred_at if occurred_at.is_a?(String)

      t = Util.to_time(occurred_at)
      raise ArgumentError, "inapp.track: occurred_at must be a String, Time, Date or DateTime" if t.nil?

      Util.iso8601_ms(t)
    end
  end
end
