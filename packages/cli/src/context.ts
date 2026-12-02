import type { FetchLike } from "./sdk.js";
import type { CredentialStore } from "./credentials/store.js";

/**
 * Everything a command touches outside its own arguments. `bin.ts` wires the
 * real process; tests pass fakes, so no test reads a real key or keychain.
 */
export interface Ctx {
  env: Record<string, string | undefined>;
  out(text: string): void;
  err(text: string): void;
  stdinIsTTY: boolean;
  /** The whole of stdin (for `login` in CI, and `--file -`). */
  readStdin(): Promise<string>;
  /** Reads a line from the terminal without echoing it. */
  promptSecret(question: string): Promise<string>;
  credentials: CredentialStore;
  fetch?: FetchLike;
  cwd: string;
}

/** Wrong flags or arguments: exit code 2, with the usage line. */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

/** A failure that already explained itself (e.g. `templates validate` found missing variables). */
export class SilentFailure extends Error {
  constructor(readonly exitCode = 1) {
    super("failed");
    this.name = "SilentFailure";
  }
}
