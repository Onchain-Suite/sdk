# frozen_string_literal: true

require_relative "lib/onchainsuite/version"

Gem::Specification.new do |spec|
  spec.name          = "onchainsuite"
  spec.version       = OnchainSuite::VERSION
  spec.authors       = ["OnchainSuite"]
  spec.summary       = "OnchainSuite server SDK: in-app events, user tokens and webhook verification"
  spec.description   = "Server-side Ruby client for the OnchainSuite API. Standard library only."
  spec.homepage      = "https://onchainsuite.com"
  spec.license       = "MIT"
  spec.required_ruby_version = ">= 2.6"

  spec.files = Dir["lib/**/*.rb"] + ["README.md"]
  spec.require_paths = ["lib"]
end
