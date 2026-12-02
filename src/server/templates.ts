import type { HttpClient } from "./http.js";
import { encodeId, paginate, toPage } from "./paging.js";
import type {
  ArchivedTemplate,
  CreateTemplateParams,
  ListTemplateVersionsParams,
  ListTemplatesParams,
  Page,
  Template,
  TemplateValidation,
  TemplateVersion,
  TemplateVariable,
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
    checkVariables(params.variables, "templates.create()");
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
    checkVariables(params.variables, "templates.update()");
    return this.http.request<Template>({
      method: "PATCH",
      path: this.path(idOrAlias),
      body: params,
    });
  }

  /**
   * `POST …/publish`: freezes the draft as the next immutable version and
   * returns it. A draft identical to the latest version returns that version
   * instead of minting a duplicate, which makes publishing safe to repeat:
   * a 5xx and a `TEMPLATE_PUBLISH_CONFLICT` (two publishes raced) are retried.
   */
  publish(idOrAlias: string): Promise<TemplateVersion> {
    return this.http.request<TemplateVersion>({
      method: "POST",
      path: `${this.path(idOrAlias)}/publish`,
      safeToRepeat: true,
      retryOnCodes: ["TEMPLATE_PUBLISH_CONFLICT"],
    });
  }

  /** `GET …/versions`: one page of published versions, newest first. */
  async versions(
    idOrAlias: string,
    params: ListTemplateVersionsParams = {},
  ): Promise<Page<TemplateVersion>> {
    const res = await this.http.request<unknown>({
      method: "GET",
      path: `${this.path(idOrAlias)}/versions`,
      query: {
        limit: params.limit,
        cursor: params.cursor === undefined ? undefined : String(params.cursor),
      },
    });
    return toPage<TemplateVersion>(res);
  }

  /** Every published version, newest first, fetching pages as you iterate. */
  versionsAll(
    idOrAlias: string,
    params: Omit<ListTemplateVersionsParams, "cursor"> = {},
  ): AsyncGenerator<TemplateVersion, void, undefined> {
    return paginate((cursor) => this.versions(idOrAlias, { ...params, cursor }));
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
   * `POST …/validate`: renders the DRAFT (or `version`) with `variables` and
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
  archive(idOrAlias: string): Promise<ArchivedTemplate> {
    return this.http.request<ArchivedTemplate>({ method: "DELETE", path: this.path(idOrAlias) });
  }

  private path(idOrAlias: string): string {
    return `/emails/templates/${encodeId(idOrAlias, "A template id or alias")}`;
  }
}

const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** The API refuses these too; checking here names the variable. */
function checkVariables(vars: TemplateVariable[] | undefined, where: string): void {
  if (vars === undefined) return;
  if (!Array.isArray(vars)) throw new TypeError(`${where}: variables must be an array`);
  for (const v of vars) {
    if (!v || typeof v.name !== "string" || !VARIABLE_NAME.test(v.name)) {
      throw new TypeError(`${where}: variable name ${JSON.stringify(v?.name)} must match [A-Za-z_][A-Za-z0-9_]{0,63}`);
    }
    if (v.required && v.default != null) {
      throw new TypeError(`${where}: variable "${v.name}" cannot be both required and have a default`);
    }
  }
}
