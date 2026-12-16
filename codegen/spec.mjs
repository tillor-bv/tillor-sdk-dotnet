// Loads the Tillor OpenAPI spec, checks it for shapes the generators cannot handle,
// and builds the operation list every SDK facade is generated from.
import { readFileSync } from "node:fs";

const METHODS = ["get", "put", "post", "delete", "patch", "head"];
const IDEMPOTENT = new Set(["get", "head", "put", "delete"]);

export async function loadSpec(source) {
  if (/^https?:\/\//.test(source)) {
    const res = await fetch(source, { headers: { "user-agent": "tillor-sdk-codegen" } });
    if (!res.ok) throw new Error(`GET ${source}: ${res.status}`);
    return await res.json();
  }
  return JSON.parse(readFileSync(source, "utf8"));
}

function ref(spec, node) {
  let n = node;
  while (n && n.$ref) {
    const parts = n.$ref.replace(/^#\//, "").split("/").map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"));
    n = parts.reduce((acc, p) => acc?.[p], spec);
  }
  return n;
}

/** A schema with every $ref inlined (a ref back into itself stays a $ref). */
export function deref(spec, node, seen = new Set()) {
  if (Array.isArray(node)) return node.map((n) => deref(spec, n, seen));
  if (!node || typeof node !== "object") return node;
  if (node.$ref) {
    if (seen.has(node.$ref)) return { $ref: node.$ref };
    const inner = new Set(seen).add(node.$ref);
    return deref(spec, ref(spec, node), inner);
  }
  return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, deref(spec, v, seen)]));
}

function* operations(spec) {
  for (const [path, item] of Object.entries(spec.paths)) {
    for (const method of METHODS) {
      if (item[method]) yield { path, method, op: item[method], item };
    }
  }
}

function walk(node, visit) {
  if (Array.isArray(node)) node.forEach((n) => walk(n, visit));
  else if (node && typeof node === "object") {
    visit(node);
    Object.values(node).forEach((n) => walk(n, visit));
  }
}

function typeOf(value) {
  if (Number.isInteger(value)) return "integer";
  if (typeof value === "number") return "number";
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "string") return "string";
  return undefined;
}

const camel = (s) => s.replace(/[-_ ]+([a-zA-Z0-9])/g, (_, c) => c.toUpperCase()).replace(/^[A-Z]/, (c) => c.toLowerCase());
const pascal = (s) => camel(s).replace(/^[a-z]/, (c) => c.toUpperCase());

/**
 * Checks the spec for the shapes the generators cannot handle. The SDKs are generated from the
 * spec as published, never from a patched copy: a problem fails the run with a list to fix upstream.
 */
export function validateSpec(spec) {
  const problems = [];
  const isInlineError = (schema) =>
    schema?.oneOf?.some((s) => s?.properties?.defined && s?.properties?.code) ?? false;
  for (const { path, method, op } of operations(spec)) {
    const where = `${method.toUpperCase()} ${path}`;
    for (const [code, response] of Object.entries(op.responses ?? {})) {
      const schema = ref(spec, response)?.content?.["application/json"]?.schema;
      if (/^[45]/.test(code) && isInlineError(schema)) problems.push(`${where}: ${code} error response is an inline oneOf, not a named schema`);
    }
    if (op.requestBody && Object.keys(ref(spec, op.requestBody)?.content ?? {}).length === 0)
      problems.push(`${where}: request body without a media type`);
    if (/\/:[A-Za-z]/.test(path)) problems.push(`${where}: Express-style path parameter`);
    const multipart = ref(spec, op.requestBody)?.content?.["multipart/form-data"]?.schema;
    for (const [prop, value] of Object.entries(multipart?.properties ?? {}))
      if (value.enum && !value.$ref) problems.push(`${where}: inline enum on multipart field "${prop}"`);
    for (const param of op.parameters ?? []) {
      const p = ref(spec, param);
      if (p?.name === "include" && p.schema?.anyOf) problems.push(`${where}: "include" is string-or-array`);
    }
    const sdk = op["x-tillor-sdk"];
    if (!sdk?.resource || !sdk?.method) problems.push(`${where}: missing x-tillor-sdk { resource, method }`);
  }
  walk(spec, (node) => {
    if (node.type !== undefined) return;
    if ("const" in node && typeOf(node.const)) problems.push(`const ${JSON.stringify(node.const)} without a type`);
    else if (Array.isArray(node.enum) && node.enum.length && typeof node.enum[0] !== "object")
      problems.push(`enum ${JSON.stringify(node.enum).slice(0, 60)} without a type`);
  });
  return [...new Set(problems)];
}

const REDIRECT_MODES = new Set(["follow", "location"]);

/** One entry per operation, in the shape every emitter reads. */
export function buildOperations(spec) {
  const ops = [];
  const seen = new Map();
  for (const { path, method, op, item } of operations(spec)) {
    const sdk = op["x-tillor-sdk"];
    if (!sdk?.resource || !sdk?.method) throw new Error(`${method.toUpperCase()} ${path}: no x-tillor-sdk`);
    const key = `${sdk.resource}.${sdk.method}`;
    if (seen.has(key)) throw new Error(`x-tillor-sdk ${key} is used twice: ${seen.get(key)} and ${method.toUpperCase()} ${path}`);
    seen.set(key, `${method.toUpperCase()} ${path}`);

    const params = [...(item.parameters ?? []), ...(op.parameters ?? [])].map((p) => ref(spec, p));
    const pathParams = [...path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
    const orgScoped = pathParams[0] === "organizationId" && path.startsWith("/orgs/{organizationId}");
    const query = params.filter((p) => p.in === "query").map((p) => p.name);
    const idempotencyHeader = params.some((p) => p.in === "header" && /^idempotency-key$/i.test(p.name));

    const ok = Object.entries(op.responses ?? {}).find(([c]) => /^2/.test(c));
    const okBody = ok ? ref(spec, ok[1]) : undefined;
    const okMedia = Object.keys(okBody?.content ?? {});
    const okSchema = ref(spec, okBody?.content?.["application/json"]?.schema);
    const paginated =
      sdk.pagination === "page" ||
      (sdk.pagination === undefined &&
        method === "get" &&
        query.includes("page") &&
        query.includes("limit") &&
        !!okSchema?.properties?.items &&
        !!okSchema?.properties?.meta);

    const body = op.requestBody ? Object.keys(ref(spec, op.requestBody).content ?? {})[0] : undefined;
    const codes = Object.keys(op.responses ?? {});
    const redirects = !ok && codes.some((c) => /^3/.test(c));
    const redirect = sdk.redirect ?? "follow";
    if (!REDIRECT_MODES.has(redirect)) throw new Error(`x-tillor-sdk ${key}: redirect must be one of ${[...REDIRECT_MODES].join(", ")}, got ${JSON.stringify(sdk.redirect)}`);
    if (sdk.redirect !== undefined && !redirects) throw new Error(`x-tillor-sdk ${key}: redirect is set, but the operation has no 3xx response without a 2xx`);
    const errors = codes
      .filter((c) => /^[45]/.test(c))
      .map((c) => [c, ref(spec, op.responses[c])?.content?.["application/json"]?.schema?.$ref?.split("/").pop()])
      .filter(([, schema]) => schema);

    ops.push({
      key,
      resource: sdk.resource,
      name: sdk.method,
      httpMethod: method,
      path,
      pathParams: orgScoped ? pathParams.slice(1) : pathParams,
      orgScoped,
      query,
      bodyMediaType: body,
      // Query parameters as the spec declares them; the SDKs serialize these themselves (deepObject included).
      queryParams: params
        .filter((p) => p.in === "query")
        .map((p) => {
          const style = p.style ?? "form";
          return { name: p.name, required: !!p.required, style, explode: p.explode ?? style === "form", description: p.description ?? "", schema: deref(spec, p.schema ?? {}) };
        }),
      responseMediaTypes: okMedia,
      binaryResponse: okMedia.length > 0 && !okMedia.includes("application/json"),
      // A redirect and no 2xx. "follow" (the default): the facade follows the Location and returns the file it
      // points at. "location": the redirect goes to a page for a browser, so the facade returns its URL.
      fileRedirect: redirects && redirect === "follow",
      locationRedirect: redirects && redirect === "location",
      errors,
      paginated,
      idempotent: IDEMPOTENT.has(method),
      acceptsIdempotencyKey: idempotencyHeader,
      summary: op.summary ?? "",
      description: op.description ?? "",
      deprecated: !!op.deprecated,
      operationId: op.operationId,
    });
  }
  return ops;
}

/** Resources as a tree: `invoices.items` becomes a child of `invoices`. */
export function resourceTree(ops) {
  const root = { name: "", children: new Map(), ops: [] };
  for (const op of ops) {
    let node = root;
    for (const part of op.resource.split(".")) {
      if (!node.children.has(part)) node.children.set(part, { name: part, children: new Map(), ops: [], parent: node });
      node = node.children.get(part);
    }
    node.ops.push(op);
  }
  return root;
}

export { camel, pascal, ref };
