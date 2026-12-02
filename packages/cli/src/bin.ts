import { homedir } from "node:os";
import { createCredentialStore, configDir } from "./credentials/store.js";
import { execFile, platformKeychain } from "./credentials/keychain.js";
import type { Ctx } from "./context.js";
import { run } from "./main.js";
import { promptSecret, readAll } from "./terminal.js";

const ctx: Ctx = {
  env: process.env,
  out: (s) => process.stdout.write(s.endsWith("\n") ? s : s + "\n"),
  err: (s) => process.stderr.write(s.endsWith("\n") ? s : s + "\n"),
  stdinIsTTY: Boolean(process.stdin.isTTY),
  readStdin: () => readAll(process.stdin),
  promptSecret: (q) => promptSecret(q, process.stdin, process.stderr),
  credentials: createCredentialStore(
    configDir(process.env, homedir()),
    process.env.ONCHAINSUITE_NO_KEYCHAIN ? null : platformKeychain(process.platform, execFile),
  ),
  cwd: process.cwd(),
};

run(process.argv.slice(2), ctx).then(
  (code) => {
    process.exitCode = code;
  },
  (e) => {
    process.stderr.write(`Unexpected error: ${e instanceof Error ? e.stack : e}\n`);
    process.exitCode = 1;
  },
);
