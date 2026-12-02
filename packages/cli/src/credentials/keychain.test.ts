import { describe, expect, it } from "vitest";
import { macKeychain, secretServiceKeychain, type Exec } from "./keychain";

function recorder(results: Array<{ code: number; stdout?: string; stderr?: string }>) {
  const calls: Array<{ cmd: string; args: string[]; stdin?: string }> = [];
  const exec: Exec = async (cmd, args, stdin) => {
    calls.push({ cmd, args, stdin });
    const r = results.shift() ?? { code: 0 };
    return { code: r.code, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };
  return { exec, calls };
}

const KEY = "sk_live_secretvalue123";

describe("macOS keychain", () => {
  it("passes the key on stdin, never in argv", async () => {
    const r = recorder([{ code: 0 }]);
    expect(await macKeychain(r.exec).set("default", KEY)).toBe(true);
    expect(r.calls[0].args).toEqual(["-i"]);
    expect(r.calls[0].args.join(" ")).not.toContain(KEY);
    expect(r.calls[0].stdin).toContain(`-s onchainsuite-cli -a default`);
    expect(r.calls[0].stdin).toContain(KEY);
  });

  it("reports failure printed by security -i even with exit 0", async () => {
    const r = recorder([{ code: 0, stderr: "SecKeychainItemCreateFromContent: error" }]);
    expect(await macKeychain(r.exec).set("default", KEY)).toBe(false);
  });

  it("refuses characters that could escape the command line", async () => {
    const r = recorder([]);
    await expect(macKeychain(r.exec).set("default", "sk_live_x -w y\nrm")).rejects.toThrow();
    expect(r.calls).toHaveLength(0);
  });

  it("get trims the output and returns null when missing", async () => {
    const r = recorder([{ code: 0, stdout: `${KEY}\n` }, { code: 44 }]);
    const k = macKeychain(r.exec);
    expect(await k.get("default")).toBe(KEY);
    expect(await k.get("other")).toBeNull();
  });
});

describe("Secret Service keychain", () => {
  it("stores through secret-tool with the key on stdin", async () => {
    const r = recorder([{ code: 0 }]);
    expect(await secretServiceKeychain(r.exec).set("default", KEY)).toBe(true);
    expect(r.calls[0].cmd).toBe("secret-tool");
    expect(r.calls[0].args).not.toContain(KEY);
    expect(r.calls[0].stdin).toBe(KEY);
  });
});
