/**
 * The MCP server is a thin layer over the SDK's server client, compiled into the
 * server's bundle from this repo's own source (esbuild inlines it at build). So
 * a release always speaks the API exactly as the SDK in the same commit
 * does, and installing it does not depend on an SDK release being on npm.
 */
export * from "../../../src/server/index.js";
