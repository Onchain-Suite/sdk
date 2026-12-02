import type { HttpClient } from "./http.js";
import { encodeId, paginate, toPage } from "./paging.js";
import type {
  CreateTemplateParams,
  ListTemplatesParams,
  Page,
  Template,
  TemplateValidation,
  TemplateVersion,
  UpdateTemplateParams,
  ValidateTemplateParams,
} from "./types.js";

/**
 * `client.templates` — stored email templates, under `/emails/templates`.
 *
 * A template has one editable **draft** and any number of immutable
 * **published versions**. Sends render the latest published version unless
 * they pin one, so editing the draft never changes mail already going out:
 * `update` → `validate` → `publish` is the whole loop.
 *
 * Everywhere an id is taken, the template's alias works too.
 *
 * Scopes: `read_write` keys can do everything; `send_only` and `read_only`
 * keys can read and validate but not create, edit, publish or archive.
 */
export class Templates {
  constructor(private readonly http: HttpClient) {}

  /** `POST /emails/templates`: the content becomes the draft. Nothing is published yet. */
  create(params: CreateTemplateParams): Promise<Template> {
    if (!params || typeof params.name !== "string" || !params.name.trim()) {
      throw new TypeError("templates.create(): name is required");
    }
    if (typeof params.subject !== "string") {
      throw new TypeError("templates.create(): subject is required");
    }
    return this.http.request<Template>({
      method: "POST",
      path: "/emails/templates",
      body: params,
    });
  }

  /** `GET /emails/templates`: one page; `q` searches name and alias. */
  async list(params: ListTemplatesParams = {}): Promise<Page<Template>> {
    const res = await this.http.request<unknown>({
      method: "GET",
      path: "/emails/templates",
      query: { limit: params.limit, cursor: params.cursor, q: params.q },
    });
    return toPage<Template>(res);
  }

  /** Every template matching `params`, fetching pages as you iterate. */
  listAll(params: ListTemplatesParams = {}): AsyncGenerator<Template, void, undefined> {
    return paginate((cursor) => this.list({ ...params, cursor }), params.cursor);
  }

  /** `GET /emails/templates/:idOrAlias`. */
  get(idOrAlias: string): Promise<Template> {
    return this.http.request<Template>({ method: "GET", path: this.path(idOrAlias) });
  }

  /** `PATCH /emails/templates/:idOrAlias`: edits the draft only. */
  update(idOrAlias: string, params: UpdateTemplateParams): Promise<Template> {
    if (!params || typeof params !== "object" || Object.keys(params).length === 0) {
      throw new TypeError("templates.update(): nothing to change");
    }
    return this.http.request<Template>({
      method: "PATCH",
      path: this.path(idOrAlias),
      body: params,
    });
  }

  /** `POST …/publish`: freezes the draft as the next immutable version and returns it. */
  publish(idOrAlias: string): Promise<TemplateVersion> {
    return this.http.request<TemplateVersion>({
      method: "POST",
      path: `${this.path(idOrAlias)}/publish`,
    });
  }

  /** `GET …/versions`: published versions, newest first. */
  async versions(idOrAlias: string): Promise<TemplateVersion[]> {
    const res = await this.http.request<unknown>({
      method: "GET",
      path: `${this.path(idOrAlias)}/versions`,
    });
    return toPage<TemplateVersion>(res).data;
  }

  /** `GET …/versions/:n`: one published version. */
  version(idOrAlias: string, n: number): Promise<TemplateVersion> {
    if (!Number.isInteger(n) || n < 1) {
      throw new TypeError("templates.version(): n must be a positive integer");
    }
    return this.http.request<TemplateVersion>({
      method: "GET",
      path: `${this.path(idOrAlias)}/versions/${n}`,
    });
  }

  /**
   * `POST …/validate`: renders the draft (or `version`) with `variables` and
   * reports `missing`, `unknown` and `warnings`. Sends nothing, so it is safe
   * to call on every keystroke of an editor.
   */
  validate(
    idOrAlias: string,
    params: ValidateTemplateParams = {},
  ): Promise<TemplateValidation> {
    return this.http.request<TemplateValidation>({
      method: "POST",
      path: `${this.path(idOrAlias)}/validate`,
      body: params,
      safeToRepeat: true,
    });
  }

  /**
   * `DELETE /emails/templates/:idOrAlias`: archives it. New sends by this
   * template fail with `TEMPLATE_NOT_FOUND`; its versions stay readable so
   * emails already sent can still be explained.
   */
  archive(idOrAlias: string): Promise<unknown> {
    return this.http.request<unknown>({ method: "DELETE", path: this.path(idOrAlias) });
  }

  private path(idOrAlias: string): string {
    return `/emails/templates/${encodeId(idOrAlias, "A template id or alias")}`;
  }
}
