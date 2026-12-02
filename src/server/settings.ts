import type { HttpClient } from "./http.js";
import type { EmailSettings } from "./types.js";

/**
 * `client.settings` — the workspace's Email API retention.
 *
 * `get` needs a `read_write` or `read_only` key; `update` a `read_write` key.
 * A `send_only` key gets `403`. On an API that predates these routes both
 * reject with `NotFoundError`.
 */
export class Settings {
  constructor(private readonly http: HttpClient) {}

  /** `GET /emails/settings` → `{ body_retention_days, log_retention_days }`. */
  get(): Promise<EmailSettings> {
    return this.http.request<EmailSettings>({ method: "GET", path: "/emails/settings" });
  }

  /**
   * `PATCH /emails/settings`. Either field may be omitted. Shortening a
   * retention deletes what is already older than it on the next hourly purge;
   * lengthening it cannot bring back what was already deleted.
   */
  update(params: Partial<EmailSettings>): Promise<EmailSettings> {
    const body: Partial<EmailSettings> = {};
    check(params?.body_retention_days, "body_retention_days", 1, 30, body);
    check(params?.log_retention_days, "log_retention_days", 30, 365, body);
    if (Object.keys(body).length === 0) {
      throw new TypeError("settings.update(): give body_retention_days and/or log_retention_days");
    }
    return this.http.request<EmailSettings>({ method: "PATCH", path: "/emails/settings", body });
  }
}

function check(
  v: number | undefined,
  name: keyof EmailSettings,
  min: number,
  max: number,
  out: Partial<EmailSettings>,
): void {
  if (v === undefined) return;
  if (!Number.isInteger(v) || v < min || v > max) {
    throw new TypeError(`settings.update(): ${name} must be a whole number from ${min} to ${max}`);
  }
  out[name] = v;
}
