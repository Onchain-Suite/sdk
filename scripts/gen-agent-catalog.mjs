#!/usr/bin/env node
/**
 * Builds `src/server/agent-api/catalog.ts` — every dashboard operation an
 * agent key can call — from two files the backend commits:
 *
 *   src/docs/agent-routes.json  which routes an agent key may call, and the
 *                               scope each needs (the backend's own registry,
 *                               snapshot-tested there)
 *   src/docs/swagger.json       the OpenAPI spec: summaries, parameters and
 *                               request body schemas
 *
 * Usage (from this repo, with the backend checked out next to it):
 *
 *   node scripts/gen-agent-catalog.mjs ../onchain-backend
 *
 * The output is committed, so the SDK, CLI and MCP build offline and a
 * release always ships exactly the catalog that was reviewed.
 */
import fs from "node:fs";
import path from "node:path";

const backend = path.resolve(process.argv[2] ?? "../onchain-backend");
const routesFile = path.join(backend, "src/docs/agent-routes.json");
const swaggerFile = path.join(backend, "src/docs/swagger.json");
const outFile = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  "../src/server/agent-api/catalog.ts",
);

for (const f of [routesFile, swaggerFile]) {
  if (!fs.existsSync(f)) {
    console.error(`gen-agent-catalog: ${f} not found`);
    process.exit(1);
  }
}

// Server-sent-event streams need a streaming client; the catalog's callers
// speak JSON request/response, and each stream has a non-streaming twin.
const { routes: allRoutes } = JSON.parse(fs.readFileSync(routesFile, "utf8"));
const routes = allRoutes.filter((r) => !/stream/i.test(r.handler));
const swagger = JSON.parse(fs.readFileSync(swaggerFile, "utf8"));
const PREFIX = "/api/v1";
const components = swagger.components?.schemas ?? {};

const kebab = (s) =>
  s
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/[_\s]+/g, "-")
    .toLowerCase();

/** Controller name minus "Controller" and the area's own words, for disambiguation. */
function stem(controller, area) {
  let s = controller.replace(/Controller$/, "");
  const areaWord = area.replace(/s$/, "");
  // Strip the area's own word only as a whole word: "IntelligenceSegments"
  // → "Segments", never "egments". Words are split on capitals first.
  const words = s.match(/[A-Z][a-z0-9]*|[a-z0-9]+/g) ?? [];
  const first = (words[0] ?? "").toLowerCase();
  if (first === areaWord || first === `${areaWord}s`) words.shift();
  s = words.join("");
  return kebab(s);
}

/** `/campaigns/:id` → `/campaigns/{id}` (swagger's form). */
const toSwaggerPath = (p) => PREFIX + p.replace(/:([A-Za-z0-9_]+)/g, "{$1}");

/** Collect the component schemas an operation uses, transitively. */
function collectRefs(node, into) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const n of node) collectRefs(n, into);
    return;
  }
  for (const [k, v] of Object.entries(node)) {
    if (k === "$ref" && typeof v === "string") {
      const name = v.split("/").pop();
      if (!into.has(name) && components[name]) {
        into.add(name);
        collectRefs(components[name], into);
      }
    } else {
      collectRefs(v, into);
    }
  }
}

/** Rewrite `#/components/schemas/X` to `#/schemas/X` (the catalog's own map). */
function rewriteRefs(node) {
  if (!node || typeof node !== "object") return node;
  if (Array.isArray(node)) return node.map(rewriteRefs);
  const out = {};
  for (const [k, v] of Object.entries(node)) {
    out[k] =
      k === "$ref" && typeof v === "string"
        ? v.replace("#/components/schemas/", "#/schemas/")
        : rewriteRefs(v);
  }
  return out;
}

// Names: `<area>.<controller stem>-<handler>`, where the stem is empty for the
// area's own controller (CampaignController → `campaigns.launch-campaign`,
// CampaignGoalsController → `campaigns.goals-list`). Stable as long as the
// backend's class and method names are, which its registry spec pins.
const used = new Set();
const missing = [];
const operations = routes.map((r) => {
  const [area, level] = r.scope.split(":");
  const s = stem(r.controller, area);
  let name = `${area}.${s ? `${s}-` : ""}${kebab(r.handler)}`;
  while (used.has(name)) name += "-2";
  used.add(name);

  const op = swagger.paths?.[toSwaggerPath(r.path)]?.[r.method.toLowerCase()];
  if (!op) missing.push(`${r.method} ${r.path}`);
  const params = (op?.parameters ?? []).filter(
    (p) => p.in === "path" || p.in === "query",
  );
  const json = op?.requestBody?.content?.["application/json"]?.schema;
  const multipart = Boolean(op?.requestBody?.content?.["multipart/form-data"]);

  return {
    name,
    area,
    level,
    method: r.method,
    path: r.path,
    summary: (op?.summary ?? "").trim() || undefined,
    description: (op?.description ?? "").trim() || undefined,
    pathParams: [...r.path.matchAll(/:([A-Za-z0-9_]+)/g)].map((m) => {
      const p = params.find((x) => x.in === "path" && x.name === m[1]);
      return { name: m[1], description: p?.description || undefined };
    }),
    queryParams: params
      .filter((p) => p.in === "query")
      .map((p) => ({
        name: p.name,
        required: Boolean(p.required),
        description: p.description || undefined,
        schema: p.schema ? rewriteRefs(p.schema) : undefined,
      })),
    body: json ? rewriteRefs(json) : undefined,
    bodyRequired: Boolean(op?.requestBody?.required) && !multipart,
    multipart: multipart || undefined,
    controller: r.controller,
    handler: r.handler,
  };
});

const refs = new Set();
for (const op of operations) {
  collectRefs(op.body ? { b: op.body } : null, refs);
  for (const q of op.queryParams) collectRefs(q.schema, refs);
}
// Collect against the swagger-form refs: re-walk the raw swagger bodies.
for (const r of routes) {
  const op = swagger.paths?.[toSwaggerPath(r.path)]?.[r.method.toLowerCase()];
  collectRefs(op?.requestBody, refs);
  collectRefs(op?.parameters, refs);
}
const schemas = {};
for (const name of [...refs].sort()) schemas[name] = rewriteRefs(components[name]);

const catalog = {
  generatedFrom: {
    routes: routes.length,
    swaggerVersion: swagger.info?.version ?? null,
  },
  operations,
  schemas,
};

fs.writeFileSync(
  outFile,
  [
    "// GENERATED by scripts/gen-agent-catalog.mjs from the backend's",
    "// src/docs/agent-routes.json + src/docs/swagger.json. Do not edit by hand.",
    "// eslint-disable",
    'import type { AgentCatalog } from "./types.js";',
    "",
    `export const CATALOG: AgentCatalog = ${JSON.stringify(catalog, null, 1)};`,
    "",
  ].join("\n"),
);
console.log(
  `gen-agent-catalog: ${operations.length} operations, ${Object.keys(schemas).length} schemas → ${path.relative(process.cwd(), outFile)}`,
);
if (missing.length) {
  console.warn(
    `gen-agent-catalog: ${missing.length} route(s) not in swagger.json (regenerate it in the backend):\n  ${missing.join("\n  ")}`,
  );
}
