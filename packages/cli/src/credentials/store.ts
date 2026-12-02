import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Keychain } from "./keychain.js";

export type Storage = "keychain" | "file";

export interface Profile {
  storage: Storage;
  /** `sk_test_…abcd`, so `whoami` can say which key without reading the secret. */
  key_hint: string;
  environment: "live" | "test";
  base_url?: string;
  /** Only when `storage` is `file`. */
  api_key?: string;
}

interface ConfigFile {
  profiles: Record<string, Profile>;
}

export interface CredentialStore {
  /** Where the config file lives, for messages. */
  readonly path: string;
  readonly keychainLabel: string | null;
  get(profile: string): Promise<(Omit<Profile, "api_key"> & { api_key: string | null }) | null>;
  save(
    profile: string,
    apiKey: string,
    opts: { storage: "auto" | Storage; base_url?: string; key_hint: string; environment: "live" | "test" },
  ): Promise<Storage>;
  remove(profile: string): Promise<boolean>;
}

export function configDir(env: Record<string, string | undefined>, home: string): string {
  return env.XDG_CONFIG_HOME
    ? join(env.XDG_CONFIG_HOME, "onchainsuite")
    : join(home, ".config", "onchainsuite");
}

/**
 * Profiles live in `<config dir>/config.json`, written 0600 in a 0700
 * directory. The key itself goes to the OS keychain when there is one; the
 * file holds it only when there is no keychain or you asked for `file`.
 */
export function createCredentialStore(dir: string, keychain: Keychain | null): CredentialStore {
  const path = join(dir, "config.json");

  async function load(): Promise<ConfigFile> {
    try {
      const parsed = JSON.parse(await readFile(path, "utf8")) as Partial<ConfigFile>;
      return { profiles: parsed.profiles ?? {} };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return { profiles: {} };
      throw new Error(`${path} is unreadable: ${(e as Error).message}`);
    }
  }

  async function persist(cfg: ConfigFile): Promise<void> {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const tmp = `${path}.${process.pid}.tmp`;
    // Written 0600 from the first byte (mode applies at creation), then
    // renamed into place, so the key is never briefly world-readable.
    await writeFile(tmp, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, path);
  }

  return {
    path,
    keychainLabel: keychain?.label ?? null,

    async get(profile) {
      const p = (await load()).profiles[profile];
      if (!p) return null;
      if (p.storage === "file") return { ...p, api_key: p.api_key ?? null };
      return { ...p, api_key: keychain ? await keychain.get(profile) : null };
    },

    async save(profile, apiKey, opts) {
      const cfg = await load();
      let storage: Storage = opts.storage === "file" ? "file" : "keychain";
      if (storage === "keychain") {
        // Read it back: `security -i` can exit 0 when the command inside it
        // failed, and a key we cannot read later is worse than a file.
        const stored =
          keychain !== null &&
          (await keychain.set(profile, apiKey).catch(() => false)) &&
          (await keychain.get(profile).catch(() => null)) === apiKey;
        if (!stored) {
          if (opts.storage === "keychain") {
            throw new Error(keychain ? `could not write to the ${keychain.label}` : "no OS keychain on this system; use --storage file");
          }
          storage = "file";
        }
      }
      if (storage === "file" && keychain) await keychain.delete(profile).catch(() => false);
      cfg.profiles[profile] = {
        storage,
        key_hint: opts.key_hint,
        environment: opts.environment,
        ...(opts.base_url ? { base_url: opts.base_url } : {}),
        ...(storage === "file" ? { api_key: apiKey } : {}),
      };
      await persist(cfg);
      return storage;
    },

    async remove(profile) {
      const cfg = await load();
      const p = cfg.profiles[profile];
      if (!p) return false;
      if (p.storage === "keychain" && keychain) await keychain.delete(profile).catch(() => false);
      delete cfg.profiles[profile];
      await persist(cfg);
      return true;
    },
  };
}
