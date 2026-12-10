# frozen_string_literal: true

# ruby -Ilib -Itest test/run_all.rb
Dir[File.join(__dir__, "test_*.rb")].sort.each { |f| require f unless f.end_with?("test_helper.rb") }
