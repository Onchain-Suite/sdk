/** The shape of the generated catalog (see scripts/gen-agent-catalog.mjs). */
export type AgentArea =
  | "campaigns"
  | "automations"
  | "audience"
  | "forms"
  | "intelligence"
  | "analytics"
  | "templates"
  | "settings";

/** read < write; send is separate and never implied by write. */
export type AgentLevel = "read" | "write" | "send";

export interface AgentOperation {
  /** Stable name, `<area>.<operation>`, e.g. `campaigns.launch-campaign`. */
  name: string;
  area: AgentArea | string;
  level: AgentLevel | string;
  method: string;
  /** Express-style path under /api/v1, e.g. `/campaigns/:id/launch`. */
  path: string;
  summary?: string;
  description?: string;
  pathParams: { name: string; description?: string }[];
  queryParams: { name: string; required: boolean; description?: string; schema?: unknown }[];
  /** JSON Schema of the request body; `$ref`s point into `schemas`. */
  body?: unknown;
  bodyRequired: boolean;
  /** A file upload: not callable through the JSON client. */
  multipart?: boolean;
  controller: string;
  handler: string;
}

export interface AgentCatalog {
  generatedFrom: { routes: number; swaggerVersion: string | null };
  operations: AgentOperation[];
  schemas: Record<string, unknown>;
}
