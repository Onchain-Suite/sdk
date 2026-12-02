import { spawn } from "node:child_process";

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  /** The binary is not installed. */
  missing?: boolean;
}

/** Runs a command, feeding `stdin`. Secrets go through stdin, never argv (argv is visible in `ps`). */
export type Exec = (cmd: string, args: string[], stdin?: string) => Promise<ExecResult>;

export const execFile: Exec = (cmd, args, stdin) =>
  new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (e: NodeJS.ErrnoException) =>
      resolve({ code: null, stdout, stderr: e.message, missing: e.code === "ENOENT" }),
    );
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(stdin ?? "");
  });

/** The OS secret store, keyed by service + account (the profile name). */
export interface Keychain {
  readonly label: string;
  set(account: string, secret: string): Promise<boolean>;
  get(account: string): Promise<string | null>;
  delete(account: string): Promise<boolean>;
}

export const SERVICE = "onchainsuite-cli";

/** macOS: the login keychain through `security`. */
export function macKeychain(exec: Exec): Keychain {
  return {
    label: "macOS Keychain",
    async set(account, secret) {
      assertSafe(account);
      assertSafe(secret);
      // `security -i` reads its command from stdin, so the key never appears
      // in a process listing the way `-w <key>` on the command line would.
      const r = await exec("/usr/bin/security", ["-i"], `add-generic-password -U -s ${SERVICE} -a ${account} -l OnchainSuite -w ${secret}\n`);
      return r.code === 0 && !/error/i.test(r.stderr);
    },
    async get(account) {
      assertSafe(account);
      const r = await exec("/usr/bin/security", ["find-generic-password", "-s", SERVICE, "-a", account, "-w"]);
      return r.code === 0 ? r.stdout.trim() || null : null;
    },
    async delete(account) {
      assertSafe(account);
      const r = await exec("/usr/bin/security", ["delete-generic-password", "-s", SERVICE, "-a", account]);
      return r.code === 0;
    },
  };
}

/** Linux: the Secret Service (GNOME Keyring, KWallet) through `secret-tool`. */
export function secretServiceKeychain(exec: Exec): Keychain {
  return {
    label: "Secret Service keyring",
    async set(account, secret) {
      const r = await exec(
        "secret-tool",
        ["store", "--label=OnchainSuite CLI", "service", SERVICE, "account", account],
        secret,
      );
      return r.code === 0;
    },
    async get(account) {
      const r = await exec("secret-tool", ["lookup", "service", SERVICE, "account", account]);
      return r.code === 0 ? r.stdout.trim() || null : null;
    },
    async delete(account) {
      const r = await exec("secret-tool", ["clear", "service", SERVICE, "account", account]);
      return r.code === 0;
    },
  };
}

/** The platform's keychain, or `null` where there is none we can drive (Windows, headless Linux). */
export function platformKeychain(platform: string, exec: Exec): Keychain | null {
  if (platform === "darwin") return macKeychain(exec);
  if (platform === "linux") return secretServiceKeychain(exec);
  return null;
}

/** Keys and profile names are checked so nothing can break out of the `security -i` command line. */
function assertSafe(s: string): void {
  if (!/^[A-Za-z0-9_.-]+$/.test(s)) throw new Error("refusing to pass an unexpected character to the keychain");
}
